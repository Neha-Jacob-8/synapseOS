import { z } from 'zod';

/**
 * Document ingestion job payloads.
 *
 * One schema per STAGE, not one per document. Extraction is the slow,
 * failure-prone step; summarisation is a cheap API call. Bundling them into a
 * single job means a transient LLM error re-extracts a 50-page PDF, so each
 * stage persists its output and enqueues the next (§3.2).
 *
 * Payloads carry IDENTIFIERS, never content. A job body large enough to hold a
 * document is a job body that will not fit in Redis, and it would put workspace
 * content somewhere with no access control in front of it.
 */

export const DOCUMENT_STAGES = ['EXTRACT', 'SUMMARISE'] as const;
export type DocumentStage = (typeof DOCUMENT_STAGES)[number];

export const documentIngestionJobSchema = z.object({
  documentId: z.string().uuid(),
  /**
   * The owner, carried so the worker can rebuild the same workspace scope the
   * request had. A worker has no HTTP request to derive it from, and guessing
   * from the row would mean the scope is whatever the row says — which is
   * exactly the check we are trying to make impossible to skip.
   */
  ownerId: z.string().uuid(),
  stage: z.enum(DOCUMENT_STAGES),
  /** Ties worker logs back to the upload that produced the job. */
  correlationId: z.string().nullable(),
});

export type DocumentIngestionJob = z.infer<typeof documentIngestionJobSchema>;

/**
 * Idempotency key. Delivery is at-least-once, so a handler must be safe to run
 * twice; keying the job id on (document, stage) also lets BullMQ collapse
 * duplicate enqueues of the same work.
 */
export const documentJobId = (documentId: string, stage: DocumentStage): string =>
  // Hyphens, not colons: BullMQ reserves `:` for its Redis key namespacing and
  // rejects any custom job id containing one.
  `document-${documentId}-${stage.toLowerCase()}`;
