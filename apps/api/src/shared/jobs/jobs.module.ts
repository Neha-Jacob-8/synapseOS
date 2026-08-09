import { Global, Injectable, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES, type QueueName } from '@synapseos/contracts';
import { Queue, type JobsOptions } from 'bullmq';
import Redis from 'ioredis';
import { AppConfig, ConfigModule } from '../config/config.module';

/**
 * Retry policy.
 *
 * Exponential backoff starting at 5s: 5s, 10s, 20s, 40s, 80s. Five attempts
 * spans a bit over two minutes, which rides out the transient failures that
 * dominate here — a rate limit, a container restart, a brief network partition
 * — without holding a job for hours.
 *
 * `removeOnComplete` keeps a short tail for debugging rather than everything:
 * an unbounded completed set is the usual reason a Redis instance runs out of
 * memory in production. Failures are kept far longer, because those are the
 * ones somebody needs to read.
 */
const DEFAULT_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: { age: 3_600, count: 1_000 },
  removeOnFail: { age: 7 * 24 * 3_600 },
};

/**
 * Where a job goes when it has exhausted every attempt.
 *
 * A dead-letter queue rather than a log line: a job that failed five times is
 * usually a bug or a poison payload, and it needs to be inspectable and
 * replayable after the fix. A log line is neither.
 */
export const DEAD_LETTER_QUEUE = 'dead-letter';

export interface DeadLetterPayload {
  readonly queue: string;
  readonly jobName: string;
  readonly jobId: string | undefined;
  readonly attemptsMade: number;
  readonly failedReason: string;
  readonly payload: unknown;
  readonly failedAt: string;
}

/**
 * Typed access to the job queues.
 *
 * Producers depend on this, never on BullMQ directly, so swapping the broker —
 * or stubbing it in a test — touches one file. Payload types come from
 * `@synapseos/contracts`, which the Python transcription worker also reads, so
 * a shape change breaks both sides at compile time rather than at runtime in
 * the worker's logs.
 */
@Injectable()
export class JobQueues implements OnModuleDestroy {
  private readonly logger = new Logger(JobQueues.name);
  private readonly queues = new Map<string, Queue>();
  private readonly connection: Redis;

  /**
   * A DEDICATED Redis connection, not the one the token denylist uses.
   *
   * The two need incompatible settings. BullMQ blocks on BRPOPLPUSH for long
   * stretches and requires `maxRetriesPerRequest: null`, or ioredis aborts
   * those reads and they surface as spurious job failures. The denylist wants
   * the opposite — fail fast, no offline queue — because a revocation check
   * that hangs holds a request open, which is worse than one that errors.
   *
   * BullMQ also takes exclusive use of a connection for blocking commands, so
   * sharing would be wrong even if the options matched.
   */
  constructor(config: AppConfig) {
    this.connection = new Redis(config.get('REDIS_URL'), { maxRetriesPerRequest: null });
  }

  private queue(name: string): Queue {
    let queue = this.queues.get(name);
    if (queue === undefined) {
      queue = new Queue(name, {
        connection: this.connection,
        defaultJobOptions: DEFAULT_JOB_OPTIONS,
      });
      this.queues.set(name, queue);
    }
    return queue;
  }

  /**
   * `jobId` is the idempotency key. BullMQ refuses to add a job whose id is
   * already present, which is what makes the outbox relay's at-least-once
   * delivery safe: a redelivered event collapses into the job already queued
   * instead of running the work twice.
   */
  async enqueue<T extends object>(
    name: QueueName,
    jobName: string,
    payload: T,
    options: { jobId?: string; delayMs?: number } = {},
  ): Promise<void> {
    await this.queue(name).add(jobName, payload, {
      ...(options.jobId === undefined ? {} : { jobId: options.jobId }),
      ...(options.delayMs === undefined ? {} : { delay: options.delayMs }),
    });
  }

  /** Called by workers when a job has exhausted its attempts. */
  async deadLetter(entry: DeadLetterPayload): Promise<void> {
    this.logger.error(
      { queue: entry.queue, jobId: entry.jobId, reason: entry.failedReason },
      'Job exhausted every attempt; moved to the dead-letter queue',
    );
    // No retries on the DLQ itself — it is a holding area, not a pipeline.
    await this.queue(DEAD_LETTER_QUEUE).add(entry.jobName, entry, { attempts: 1 });
  }

  /** Queue depth, for the readiness probe and the Phase 9 dashboard. */
  async depth(name: QueueName): Promise<{ waiting: number; active: number; failed: number }> {
    const queue = this.queue(name);
    const [waiting, active, failed] = await Promise.all([
      queue.getWaitingCount(),
      queue.getActiveCount(),
      queue.getFailedCount(),
    ]);
    return { waiting, active, failed };
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([...this.queues.values()].map((queue) => queue.close()));
    await this.connection.quit();
  }
}

@Global()
@Module({
  imports: [ConfigModule],
  providers: [JobQueues],
  exports: [JobQueues],
})
export class JobsModule {}

export { QUEUE_NAMES };
