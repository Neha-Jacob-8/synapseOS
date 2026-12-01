import {
  AggregateRoot,
  ConflictError,
  DocumentId,
  DomainEvent,
  ValidationError,
  err,
  ok,
  type Result,
  type UserId,
} from '../../../shared/kernel';
import { validateSize, type SupportedMimeType } from './file-type';

export const DOCUMENT_STATUSES = [
  'AWAITING_UPLOAD',
  'EXTRACTING',
  'SUMMARISING',
  'READY',
  'FAILED_EXTRACTION',
  'FAILED_SUMMARY',
] as const;

export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];

export class DocumentIngested extends DomainEvent {
  readonly eventName = 'documents.ingested';

  constructor(
    readonly documentId: DocumentId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

/**
 * The document now has text worth indexing.
 *
 * Emitted after extraction AND again after summarisation: the summary is part
 * of what gets searched, so an index built from extraction alone would be
 * missing the densest, most human-readable part of the row.
 */
export class DocumentIndexable extends DomainEvent {
  readonly eventName = 'documents.indexable';

  constructor(
    readonly documentId: DocumentId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

/**
 * A failed stage is to be run again.
 *
 * A retry has to be an event, not just a status change: nothing polls for
 * documents sitting in EXTRACTING, so without a fresh outbox row — and with it
 * a fresh job — a retried document would wait forever.
 */
export class DocumentRetryRequested extends DomainEvent {
  readonly eventName = 'documents.retry_requested';

  constructor(
    readonly documentId: DocumentId,
    readonly ownerId: UserId,
    readonly stage: 'EXTRACT' | 'SUMMARISE',
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

/** A stage failed for good. Only the dashboard listens: it counts failures. */
export class DocumentFailed extends DomainEvent {
  readonly eventName = 'documents.failed';

  constructor(
    readonly documentId: DocumentId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

export interface DocumentSnapshot {
  readonly id: DocumentId;
  readonly ownerId: UserId;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly storageKey: string;
  readonly contentHash: string | null;
  readonly status: DocumentStatus;
  readonly failureReason: string | null;
  readonly extractedText: string | null;
  readonly wordCount: number | null;
  readonly summary: string | null;
  readonly keyPoints: string[] | null;
  readonly uploadedAt: Date;
  readonly readyAt: Date | null;
}

/**
 * An uploaded file and everything derived from it.
 *
 * The status is the ingestion STAGE, and the entity owns the transitions. Each
 * stage persists its own output before the next begins (§3.2), so a retry
 * resumes from the last durable point rather than restarting — which matters
 * because extraction is expensive and summarisation is not.
 *
 * `AWAITING_UPLOAD` exists because uploads bypass the API: the row is created,
 * a presigned URL is handed out, and the bytes arrive later (or never). A
 * document in that state is a record with no file behind it yet, and the rest
 * of the system has to be able to tell.
 */
export class Document extends AggregateRoot {
  private constructor(
    readonly id: DocumentId,
    readonly ownerId: UserId,
    readonly filename: string,
    readonly mimeType: string,
    readonly sizeBytes: number,
    readonly storageKey: string,
    private _contentHash: string | null,
    private _status: DocumentStatus,
    private _failureReason: string | null,
    private _extractedText: string | null,
    private _wordCount: number | null,
    private _summary: string | null,
    private _keyPoints: string[] | null,
    readonly uploadedAt: Date,
    private _readyAt: Date | null,
  ) {
    super();
  }

  get status(): DocumentStatus {
    return this._status;
  }
  get failureReason(): string | null {
    return this._failureReason;
  }
  get extractedText(): string | null {
    return this._extractedText;
  }
  get wordCount(): number | null {
    return this._wordCount;
  }
  get summary(): string | null {
    return this._summary;
  }
  get keyPoints(): string[] | null {
    return this._keyPoints;
  }
  get contentHash(): string | null {
    return this._contentHash;
  }
  get readyAt(): Date | null {
    return this._readyAt;
  }

  /** True while the pipeline still owes this document work. */
  get isProcessing(): boolean {
    return this._status === 'EXTRACTING' || this._status === 'SUMMARISING';
  }

  get hasFailed(): boolean {
    return this._status === 'FAILED_EXTRACTION' || this._status === 'FAILED_SUMMARY';
  }

  static register(input: {
    id: DocumentId;
    ownerId: UserId;
    filename: string;
    mimeType: SupportedMimeType;
    sizeBytes: number;
    storageKey: string;
    now: Date;
  }): Result<Document, ValidationError> {
    const filename = input.filename.trim();
    if (filename.length === 0) {
      return err(new ValidationError('Filename is required', 'documents.filename_required'));
    }
    if (filename.length > 400) {
      return err(new ValidationError('Filename is too long', 'documents.filename_too_long'));
    }

    const size = validateSize(input.sizeBytes);
    if (size.isErr()) return err(size.unwrapErr());

    return ok(
      new Document(
        input.id,
        input.ownerId,
        filename,
        input.mimeType,
        input.sizeBytes,
        input.storageKey,
        null,
        'AWAITING_UPLOAD',
        null,
        null,
        null,
        null,
        null,
        input.now,
        null,
      ),
    );
  }

  static fromSnapshot(snapshot: DocumentSnapshot): Document {
    return new Document(
      snapshot.id,
      snapshot.ownerId,
      snapshot.filename,
      snapshot.mimeType,
      snapshot.sizeBytes,
      snapshot.storageKey,
      snapshot.contentHash,
      snapshot.status,
      snapshot.failureReason,
      snapshot.extractedText,
      snapshot.wordCount,
      snapshot.summary,
      snapshot.keyPoints,
      snapshot.uploadedAt,
      snapshot.readyAt,
    );
  }

  /**
   * The client reports the upload finished; the caller has verified with the
   * storage layer that the object actually exists.
   *
   * Emits `DocumentIngested`, which the outbox relay routes to the ingestion
   * queue. The entity does not enqueue anything itself — it records a fact,
   * and the repository writes it in the same transaction as the row.
   */
  confirmUploaded(now: Date): Result<void, ConflictError> {
    if (this._status !== 'AWAITING_UPLOAD') {
      return err(
        new ConflictError(
          `Upload was already confirmed (status: ${this._status})`,
          'documents.already_uploaded',
        ),
      );
    }

    this._status = 'EXTRACTING';
    this.recordEvent(new DocumentIngested(this.id, this.ownerId, now));
    return ok(undefined);
  }

  /**
   * Extraction succeeded. Persisting the text here, before summarisation runs,
   * is the whole point of staging: a failed summary retries one API call
   * instead of re-parsing the file.
   */
  completeExtraction(input: { text: string; contentHash: string; now: Date }): void {
    this._extractedText = input.text;
    this._wordCount = countWords(input.text);
    this._contentHash = input.contentHash;
    this._failureReason = null;
    this._status = 'SUMMARISING';
    // Searchable as soon as there is text — the user should not have to wait
    // for a summary before the document is findable.
    this.recordEvent(new DocumentIndexable(this.id, this.ownerId, input.now));
  }

  completeSummary(input: { summary: string; keyPoints: string[]; now: Date }): void {
    this._summary = input.summary;
    this._keyPoints = input.keyPoints;
    this._failureReason = null;
    this._status = 'READY';
    this._readyAt = input.now;
    // Re-index: the summary is part of the searchable content.
    this.recordEvent(new DocumentIndexable(this.id, this.ownerId, input.now));
  }

  /**
   * Record a stage failure.
   *
   * The reason is stored so the UI can say what went wrong rather than
   * "processing failed" — an encrypted PDF and a transient API error need
   * different actions from the person who uploaded it.
   *
   * Called only once retrying has stopped being worthwhile. A document shown
   * as FAILED while the queue is still retrying it would also make the queue's
   * next attempt skip it, since each stage runs only from its own status.
   */
  failStage(stage: 'EXTRACT' | 'SUMMARISE', reason: string, now: Date): void {
    this._status = stage === 'EXTRACT' ? 'FAILED_EXTRACTION' : 'FAILED_SUMMARY';
    this._failureReason = reason.slice(0, 2_000);
    this.recordEvent(new DocumentFailed(this.id, this.ownerId, now));
  }

  /**
   * Re-run the failed stage. Resumes from the last durable point: a failed
   * summary goes back to SUMMARISING with the extracted text intact, so the
   * expensive work is not repeated.
   */
  retry(now: Date): Result<'EXTRACT' | 'SUMMARISE', ConflictError> {
    let stage: 'EXTRACT' | 'SUMMARISE';
    if (this._status === 'FAILED_EXTRACTION') {
      this._status = 'EXTRACTING';
      stage = 'EXTRACT';
    } else if (this._status === 'FAILED_SUMMARY') {
      this._status = 'SUMMARISING';
      stage = 'SUMMARISE';
    } else {
      return err(
        new ConflictError(
          `Only a failed document can be retried (status: ${this._status})`,
          'documents.not_retryable',
        ),
      );
    }

    this._failureReason = null;
    this.recordEvent(new DocumentRetryRequested(this.id, this.ownerId, stage, now));
    return ok(stage);
  }
}

const countWords = (text: string): number => {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
};
