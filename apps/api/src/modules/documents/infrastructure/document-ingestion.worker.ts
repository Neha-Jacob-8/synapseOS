import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { QUEUE_NAMES, documentJobId } from '@synapseos/contracts';
import { Worker, type Job } from 'bullmq';
import Redis from 'ioredis';
import { DocumentId, UserId } from '../../../shared/kernel';
import { AppConfig } from '../../../shared/config/config.module';
import { JobQueues } from '../../../shared/jobs/jobs.module';
import { ProcessDocumentStageUseCase } from '../application/use-cases/document.use-cases';

/**
 * Two at a time.
 *
 * Extraction loads a whole file into memory (capped at 50 MB) and PDF parsing
 * is CPU-bound. Higher concurrency in a single Node process does not buy
 * throughput on CPU-bound work — it buys memory pressure and a blocked event
 * loop that stalls HTTP requests sharing the process.
 */
const CONCURRENCY = 2;

/**
 * The document ingestion worker.
 *
 * In-process for now, which is the right call at this size: one deployable,
 * one set of credentials, no duplicated wiring. It is deliberately easy to
 * lift out — the worker owns no business logic, only the queue plumbing around
 * `ProcessDocumentStageUseCase`.
 *
 * Runs on the same flag as the relay: with several API replicas, a worker on
 * each is usually fine (BullMQ distributes), but the flag makes it a decision
 * rather than an accident.
 */
@Injectable()
export class DocumentIngestionWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DocumentIngestionWorker.name);
  private worker: Worker | null = null;
  private connection: Redis | null = null;

  constructor(
    private readonly process: ProcessDocumentStageUseCase,
    private readonly queues: JobQueues,
    private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    if (!this.config.get('OUTBOX_RELAY_ENABLED')) {
      this.logger.log('Document ingestion worker is disabled in this process');
      return;
    }

    // Its own connection: BullMQ holds it open on a blocking read.
    this.connection = new Redis(this.config.get('REDIS_URL'), { maxRetriesPerRequest: null });

    this.worker = new Worker(
      QUEUE_NAMES.DOCUMENT_INGESTION,
      async (job) => this.handle(job),
      { connection: this.connection, concurrency: CONCURRENCY },
    );

    this.worker.on('failed', (job, error) => {
      // Only dead-letter once every attempt is spent; earlier failures are
      // retries in progress, not incidents.
      if (job !== undefined && job.attemptsMade >= (job.opts.attempts ?? 1)) {
        void this.queues.deadLetter({
          queue: QUEUE_NAMES.DOCUMENT_INGESTION,
          jobName: job.name,
          jobId: job.id,
          attemptsMade: job.attemptsMade,
          failedReason: error.message,
          payload: job.data,
          failedAt: new Date().toISOString(),
        });
      }
    });

    this.logger.log(`Document ingestion worker started (concurrency ${CONCURRENCY})`);
  }

  async onModuleDestroy(): Promise<void> {
    // Close the worker first so it stops claiming jobs, then the connection.
    // Reversing this drops jobs mid-flight back onto the queue as stalled.
    await this.worker?.close();
    await this.connection?.quit();
  }

  /**
   * Two job shapes arrive on this queue:
   *
   *   `documents.ingested`  — from the outbox relay, meaning EXTRACT
   *   `documents.summarise` — enqueued by this worker after a good extraction
   *
   * The relay publishes generically; it knows nothing about documents, so the
   * stage is decided here rather than by the producer.
   */
  private async handle(job: Job): Promise<void> {
    const data = job.data as { aggregateId?: string; payload?: { ownerId?: string } };

    if (typeof data.aggregateId !== 'string' || typeof data.payload?.ownerId !== 'string') {
      // Malformed beyond recovery. Throwing would retry five times and then
      // dead-letter it; failing immediately puts it there without the delay.
      throw new Error(`Malformed ingestion job: ${JSON.stringify(job.data).slice(0, 200)}`);
    }

    const documentId = DocumentId(data.aggregateId);
    const ownerId = UserId(data.payload.ownerId);

    if (job.name === 'documents.summarise') {
      await this.process.execute({ documentId, ownerId, stage: 'SUMMARISE' });
      return;
    }

    const extracted = await this.process.execute({ documentId, ownerId, stage: 'EXTRACT' });

    /**
     * Summarisation is enqueued as a SEPARATE job rather than chained inline.
     * That is the whole point of staging: a failed summary retries one API call
     * instead of re-parsing the file. The job id makes the enqueue idempotent,
     * so a redelivered EXTRACT cannot queue a second summary.
     */
    if (extracted === 'done') {
      await this.queues.enqueue(
        QUEUE_NAMES.DOCUMENT_INGESTION,
        'documents.summarise',
        { aggregateId: documentId, payload: { ownerId, stage: 'SUMMARISE' } },
        { jobId: documentJobId(documentId, 'SUMMARISE') },
      );
    }
  }
}
