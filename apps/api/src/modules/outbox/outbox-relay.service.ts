import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES, type QueueName } from '@synapseos/contracts';
import { AppConfig } from '../../shared/config/config.module';
import { PrismaService } from '../../shared/persistence/prisma.service';
import { JobQueues } from '../../shared/jobs/jobs.module';

/**
 * Which queue an event belongs on.
 *
 * An event with no route is a bug, not a default: silently dropping it would
 * mean the write succeeded and the follow-up work simply never happened, with
 * nothing to notice. Unrouted events are logged and marked handled so the
 * relay does not spin on them forever.
 */
const ROUTES: Readonly<Record<string, readonly QueueName[]>> = {
  'documents.ingested': [QUEUE_NAMES.DOCUMENT_INGESTION, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'documents.retry_requested': [QUEUE_NAMES.DOCUMENT_INGESTION, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.transcription_requested': [QUEUE_NAMES.MEETING_PROCESSING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.summary_requested': [QUEUE_NAMES.MEETING_PROCESSING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  // Search indexing and the dashboard. The producers do not know either
  // exists — they record facts, and routing is decided here.
  'tasks.created': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'tasks.changed': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'tasks.completed': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'tasks.deleted': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'documents.indexable': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'documents.deleted': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.indexable': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.deleted': [QUEUE_NAMES.SEARCH_INDEXING, QUEUE_NAMES.DASHBOARD_PROJECTION],
  // Status changes only the dashboard cares about.
  'documents.failed': [QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.failed': [QUEUE_NAMES.DASHBOARD_PROJECTION],
  'meetings.action_item_resolved': [QUEUE_NAMES.DASHBOARD_PROJECTION],
};

const BATCH_SIZE = 100;
const POLL_INTERVAL_MS = 1_000;
const MAX_ATTEMPTS = 10;

/**
 * The transactional outbox relay (§3.2).
 *
 * Domain writes record their events in `outbox_events` inside the same
 * transaction as the row. This drains that table into BullMQ.
 *
 * The alternative — enqueueing directly from the use case — looks simpler and
 * is wrong: the enqueue and the database commit are two systems, so a
 * transaction that rolls back after a successful enqueue leaves a job whose
 * row never existed. The worker then processes a document nobody uploaded.
 *
 * Delivery is AT LEAST ONCE. The relay can publish and then die before marking
 * the row, so every handler must be idempotent — which is what the
 * `(aggregate, stage)` job ids in `@synapseos/contracts` are for: a duplicate
 * publish collapses into the job already queued.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OutboxRelay.name);
  private timer: NodeJS.Timeout | null = null;
  private draining = false;
  private stopped = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: JobQueues,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get('OUTBOX_RELAY_ENABLED')) {
      this.logger.log('Outbox relay polling is disabled; drain() can still be called directly');
      return;
    }

    // Polling rather than LISTEN/NOTIFY: a notification is lost if no one is
    // connected when it fires, so recovery would still need a periodic sweep.
    // One sweep that always works beats two mechanisms where the fast one is
    // load-bearing and the slow one is rarely exercised.
    this.schedule();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.drain().finally(() => this.schedule());
    }, POLL_INTERVAL_MS);
    // Do not hold the process open on this timer alone.
    this.timer.unref();
  }

  /**
   * Publish one batch. Public so tests can drive it deterministically rather
   * than waiting on the poll interval.
   */
  async drain(): Promise<number> {
    // A single relay instance must not overlap with itself; overlapping passes
    // would publish the same rows twice for no benefit.
    if (this.draining) return 0;
    this.draining = true;

    try {
      const pending = await this.prisma.outboxEvent.findMany({
        where: { publishedAt: null, attempts: { lt: MAX_ATTEMPTS } },
        orderBy: { occurredAt: 'asc' },
        take: BATCH_SIZE,
      });

      let published = 0;

      for (const event of pending) {
        const queues = ROUTES[event.eventName];

        if (queues === undefined) {
          this.logger.warn(
            { eventName: event.eventName, id: event.id },
            'Outbox event has no queue route; marking handled so the relay does not spin on it',
          );
          await this.markPublished(event.id);
          continue;
        }

        try {
          // Fan-out. Each queue gets the same job id, so after a partial
          // failure the retry collapses into the jobs that already landed.
          for (const queue of queues) {
          await this.queues.enqueue(
            queue,
            event.eventName,
            {
              eventName: event.eventName,
              aggregateType: event.aggregateType,
              aggregateId: event.aggregateId,
              correlationId: event.correlationId,
              payload: event.payload,
            },
            /**
             * Idempotency: a redelivery of this exact row collapses into the
             * job already queued instead of running the work again.
             *
             * Hyphen, not colon. BullMQ reserves `:` for its own Redis key
             * namespacing and rejects a custom id containing one — and it does
             * so per job, so the symptom is every publish failing with
             * "Custom Id cannot contain :" while the relay looks healthy.
             */
            { jobId: `outbox-${event.id}` },
          );
          }

          await this.markPublished(event.id);
          published += 1;
        } catch (error) {
          // Record the failure and move on. One poison event must not block
          // every event behind it — that is a queue-wide outage caused by a
          // single bad row.
          await this.prisma.outboxEvent.update({
            where: { id: event.id },
            data: {
              attempts: { increment: 1 },
              lastError: error instanceof Error ? error.message : String(error),
            },
          });
          this.logger.error(
            { err: error, id: event.id, eventName: event.eventName },
            'Failed to publish an outbox event',
          );
        }
      }

      return published;
    } finally {
      this.draining = false;
    }
  }

  private async markPublished(id: string): Promise<void> {
    await this.prisma.outboxEvent.update({
      where: { id },
      data: { publishedAt: new Date() },
    });
  }

  /**
   * Events that have exhausted their attempts. Surfaced for the readiness
   * probe and the Phase 9 dashboard: a growing count here means domain writes
   * are succeeding while their follow-up work silently is not, which is
   * exactly the failure the outbox exists to make visible.
   */
  async stuckCount(): Promise<number> {
    return this.prisma.outboxEvent.count({
      where: { publishedAt: null, attempts: { gte: MAX_ATTEMPTS } },
    });
  }
}
