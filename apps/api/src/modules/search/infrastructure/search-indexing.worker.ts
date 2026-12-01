import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES } from '@synapseos/contracts';
import { Worker, type Job } from 'bullmq';
import Redis from 'ioredis';
import { AppConfig } from '../../../shared/config/config.module';
import { JobQueues } from '../../../shared/jobs/jobs.module';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { BackfillEmbeddingsUseCase, IndexEntityUseCase } from '../application/use-cases/search.use-cases';

/** How often to sweep for rows still missing a vector. */
const BACKFILL_INTERVAL_MS = 15_000;

/**
 * Keeps the search index in step with tasks, documents and meetings.
 *
 * Reads the source row at index time rather than trusting the event payload.
 * An event describes what happened at one instant; by the time the job runs the
 * row may have changed again, and indexing the stale payload would leave the
 * index permanently behind by one edit. Reading current state makes the job
 * naturally idempotent — running it twice produces the same index row.
 *
 * It queries the source TABLES directly, which is the one
 * place this codebase crosses a module boundary at the data layer. The
 * alternative — importing both modules' repositories — would make the search
 * module depend on every module it indexes.
 * A read-only projection is the lesser coupling, and it is confined to this
 * file.
 */
@Injectable()
export class SearchIndexingWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SearchIndexingWorker.name);
  private worker: Worker | null = null;
  private connection: Redis | null = null;
  private backfillTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly indexEntity: IndexEntityUseCase,
    private readonly backfill: BackfillEmbeddingsUseCase,
    private readonly prisma: PrismaService,
    private readonly queues: JobQueues,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get('OUTBOX_RELAY_ENABLED')) {
      this.logger.log('Search indexing worker is disabled in this process');
      return;
    }

    this.connection = new Redis(this.config.get('REDIS_URL'), { maxRetriesPerRequest: null });
    this.worker = new Worker(QUEUE_NAMES.SEARCH_INDEXING, async (job) => this.handle(job), {
      connection: this.connection,
      concurrency: 4,
    });

    this.worker.on('failed', (job, error) => {
      if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.queues.deadLetter({
          queue: QUEUE_NAMES.SEARCH_INDEXING,
          jobName: job.name,
          jobId: job.id,
          attemptsMade: job.attemptsMade,
          failedReason: error.message,
          payload: job.data,
          failedAt: new Date().toISOString(),
        });
      }
    });

    this.scheduleBackfill();
    this.logger.log('Search indexing worker started');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.backfillTimer !== null) clearTimeout(this.backfillTimer);
    await this.worker?.close();
    await this.connection?.quit();
  }

  private scheduleBackfill(): void {
    this.backfillTimer = setTimeout(() => {
      void this.backfill
        .execute()
        .catch((error: unknown) => this.logger.error({ err: error }, 'Embedding backfill failed'))
        .finally(() => this.scheduleBackfill());
    }, BACKFILL_INTERVAL_MS);
    this.backfillTimer.unref();
  }

  /** Handles the outbox envelope emitted by the tasks, documents and meetings modules. */
  private async handle(job: Job): Promise<void> {
    const data = job.data as { eventName?: string; aggregateType?: string; aggregateId?: string };
    const { aggregateType, aggregateId } = data;

    if (typeof aggregateId !== 'string') {
      throw new Error(`Malformed indexing job: ${JSON.stringify(job.data).slice(0, 200)}`);
    }

    if (aggregateType === 'Task') return this.indexTask(aggregateId);
    if (aggregateType === 'Document') return this.indexDocument(aggregateId);
    if (aggregateType === 'Meeting') return this.indexMeeting(aggregateId);

    this.logger.warn({ aggregateType }, 'Indexing job for an unknown aggregate type');
  }

  private async indexTask(taskId: string): Promise<void> {
    const task = await this.prisma.task.findUnique({ where: { id: taskId } });

    if (task === null) {
      // Deleted between the event and this job. Removing the index row here is
      // also what handles deletion, since a delete emits the same event.
      await this.indexEntity.remove('TASK', taskId);
      return;
    }

    await this.indexEntity.upsert({
      entityType: 'TASK',
      entityId: task.id,
      ownerId: task.ownerId,
      title: task.title,
      content: [task.title, task.description ?? ''].join('\n').trim(),
      sourceUpdatedAt: task.updatedAt,
    });
  }

  private async indexDocument(documentId: string): Promise<void> {
    const document = await this.prisma.document.findUnique({ where: { id: documentId } });

    if (document === null) {
      await this.indexEntity.remove('DOCUMENT', documentId);
      return;
    }

    /**
     * Nothing worth searching until extraction has run. Indexing the filename
     * alone would produce a result that matches a query and then shows an
     * empty snippet, which reads as a broken search rather than a document
     * still being processed.
     */
    const body = document.extractedText ?? document.summary;
    if (body === null || body.trim() === '') return;

    await this.indexEntity.upsert({
      entityType: 'DOCUMENT',
      entityId: document.id,
      ownerId: document.ownerId,
      title: document.filename,
      // Summary first: it is dense and human-written, so keyword hits in it
      // are more likely to be what the searcher meant than a passing mention
      // on page 40.
      content: [document.summary ?? '', body].join('\n\n').trim(),
      sourceUpdatedAt: document.updatedAt,
    });
  }

  /**
   * One entry per meeting: title plus the whole transcript, like documents.
   *
   * Per-segment entries would let a hit deep-link to the moment it was said,
   * but would also flood results with near-duplicate rows from one meeting.
   * Worth revisiting alongside chunked embeddings, which long transcripts need
   * for good semantic recall.
   */
  private async indexMeeting(meetingId: string): Promise<void> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id: meetingId } });

    if (meeting === null) {
      await this.indexEntity.remove('MEETING', meetingId);
      return;
    }
    // Not searchable until there is a transcript, for the same reason as
    // documents before extraction. From then on it is, whatever the summary
    // stage is doing.
    if (meeting.transcribedAt === null) return;

    const segments = await this.prisma.transcriptSegment.findMany({
      where: { meetingId },
      orderBy: { position: 'asc' },
      select: { speaker: true, text: true },
    });
    const transcript = segments
      .map((segment) => (segment.speaker === null ? segment.text : `${segment.speaker}: ${segment.text}`))
      .join('\n');
    if (transcript.trim() === '' && meeting.summary === null) return;

    await this.indexEntity.upsert({
      entityType: 'MEETING',
      entityId: meeting.id,
      ownerId: meeting.ownerId,
      title: meeting.title,
      // The summary first: it is the densest statement of what the meeting was
      // about, as with documents.
      content: [meeting.title, meeting.summary ?? '', transcript].filter((part) => part !== '').join('\n\n'),
      sourceUpdatedAt: meeting.updatedAt,
    });
  }
}
