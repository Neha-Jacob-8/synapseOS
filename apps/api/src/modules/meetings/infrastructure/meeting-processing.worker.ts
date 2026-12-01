import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES } from '@synapseos/contracts';
import { Worker, type Job } from 'bullmq';
import Redis from 'ioredis';
import { MeetingId, UserId } from '../../../shared/kernel';
import { AppConfig } from '../../../shared/config/config.module';
import { JobQueues } from '../../../shared/jobs/jobs.module';
import { ProcessMeetingStageUseCase } from '../application/use-cases/meeting.use-cases';

/**
 * Two at a time. Each job runs ffmpeg (CPU-bound, in a child process) and then
 * waits on the transcription API; more than that in one process mostly buys
 * rate-limit errors.
 */
const CONCURRENCY = 2;

/**
 * Meeting pipeline worker. Queue plumbing only — the rules live in
 * `ProcessMeetingStageUseCase`, so they are testable without Redis.
 *
 * Runs in the API process on the same flag as the outbox relay, like the
 * document worker.
 */
@Injectable()
export class MeetingProcessingWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(MeetingProcessingWorker.name);
  private worker: Worker | null = null;
  private connection: Redis | null = null;

  constructor(
    private readonly process: ProcessMeetingStageUseCase,
    private readonly queues: JobQueues,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get('OUTBOX_RELAY_ENABLED')) {
      this.logger.log('Meeting processing worker is disabled in this process');
      return;
    }

    this.connection = new Redis(this.config.get('REDIS_URL'), { maxRetriesPerRequest: null });
    this.worker = new Worker(QUEUE_NAMES.MEETING_PROCESSING, async (job) => this.handle(job), {
      connection: this.connection,
      concurrency: CONCURRENCY,
      /**
       * Transcribing an hour of audio takes minutes. BullMQ renews the lock
       * while the handler runs, but a long ffmpeg pass on a loaded machine can
       * delay a renewal; a generous lock keeps the job from being declared
       * stalled and handed to a second worker mid-transcription.
       */
      lockDuration: 5 * 60_000,
    });

    this.worker.on('failed', (job, error) => {
      if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.queues.deadLetter({
          queue: QUEUE_NAMES.MEETING_PROCESSING,
          jobName: job.name,
          jobId: job.id,
          attemptsMade: job.attemptsMade,
          failedReason: error.message,
          payload: job.data,
          failedAt: new Date().toISOString(),
        });
      }
    });

    this.logger.log(`Meeting processing worker started (concurrency ${CONCURRENCY})`);
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.connection?.quit();
  }

  /**
   * Both job shapes come from the outbox relay:
   *
   *   `meetings.transcription_requested` — TRANSCRIBE
   *   `meetings.summary_requested`       — SUMMARISE
   */
  private async handle(job: Job): Promise<void> {
    const data = job.data as { aggregateId?: string; payload?: { ownerId?: string } };

    if (typeof data.aggregateId !== 'string' || typeof data.payload?.ownerId !== 'string') {
      throw new Error(`Malformed meeting job: ${JSON.stringify(job.data).slice(0, 200)}`);
    }

    const stage = job.name === 'meetings.summary_requested' ? 'SUMMARISE' : 'TRANSCRIBE';
    const outcome = await this.process.execute({
      meetingId: MeetingId(data.aggregateId),
      ownerId: UserId(data.payload.ownerId),
      stage,
      // attemptsMade counts attempts already finished, so this one is the
      // last when one more would reach the limit.
      finalAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
    });

    this.logger.log({ meetingId: data.aggregateId, stage, outcome }, 'Meeting job finished');
  }
}
