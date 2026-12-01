import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES } from '@synapseos/contracts';
import { Worker, type Job } from 'bullmq';
import Redis from 'ioredis';
import { AppConfig } from '../../../shared/config/config.module';
import { JobQueues } from '../../../shared/jobs/jobs.module';
import { RefreshDashboardUseCase } from '../application/dashboard.use-cases';

/**
 * Keeps each user's dashboard snapshot current. Every event about a user's
 * tasks, meetings or documents lands here; the worker rebuilds that user's
 * snapshot, skipping when one built after the event already exists.
 */
@Injectable()
export class DashboardProjectionWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DashboardProjectionWorker.name);
  private worker: Worker | null = null;
  private connection: Redis | null = null;

  constructor(
    private readonly refresh: RefreshDashboardUseCase,
    private readonly queues: JobQueues,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get('OUTBOX_RELAY_ENABLED')) {
      this.logger.log('Dashboard projection worker is disabled in this process');
      return;
    }
    this.connection = new Redis(this.config.get('REDIS_URL'), { maxRetriesPerRequest: null });
    this.worker = new Worker(QUEUE_NAMES.DASHBOARD_PROJECTION, async (job) => this.handle(job), {
      connection: this.connection,
      concurrency: 2,
    });
    this.worker.on('failed', (job, error) => {
      if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.queues.deadLetter({
          queue: QUEUE_NAMES.DASHBOARD_PROJECTION,
          jobName: job.name,
          jobId: job.id,
          attemptsMade: job.attemptsMade,
          failedReason: error.message,
          payload: job.data,
          failedAt: new Date().toISOString(),
        });
      }
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.connection?.quit();
  }

  /** Any routed event carrying an `ownerId`. */
  async handle(job: Pick<Job, 'data' | 'timestamp'>): Promise<void> {
    const ownerId = (job.data as { payload?: { ownerId?: unknown } }).payload?.ownerId;
    if (typeof ownerId !== 'string') {
      throw new Error(`Dashboard job without an owner: ${JSON.stringify(job.data).slice(0, 200)}`);
    }
    // The event was committed before it was enqueued at `timestamp`, so any
    // snapshot built after that already includes it.
    await this.refresh.execute(ownerId, new Date(job.timestamp));
  }
}
