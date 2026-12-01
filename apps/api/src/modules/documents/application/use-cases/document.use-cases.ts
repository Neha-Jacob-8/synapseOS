import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import {
  Clock,
  ConflictError,
  DocumentId,
  FileStorage,
  IdGenerator,
  NotFoundError,
  ValidationError,
  err,
  ok,
  type DomainError,
  type Result,
  type UserId,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import { Document } from '../../domain/document.entity';
import { validateSize, type SupportedMimeType } from '../../domain/file-type';
import {
  ContentExtractor,
  DocumentRepository,
  DocumentSummariser,
  ExtractionFailed,
  type DocumentPage,
  type DocumentQuery,
} from '../ports/document.ports';

export interface RequestUploadInput {
  readonly filename: string;
  readonly mimeType: SupportedMimeType;
  readonly sizeBytes: number;
}

export interface UploadTicket {
  readonly documentId: DocumentId;
  readonly uploadUrl: string;
  readonly expiresAt: Date;
}

/**
 * Step one of a two-step upload.
 *
 * The row is created and a presigned URL handed back; the browser PUTs the
 * bytes straight to object storage. The API never touches the file, which is
 * what keeps a 50 MB upload from occupying a Node process for its duration.
 *
 * The cost is a window where the record exists and the file does not — hence
 * `AWAITING_UPLOAD`, and hence `ConfirmUploadUseCase` verifying with the
 * storage layer rather than believing the client.
 */
@Injectable()
export class RequestUploadUseCase {
  constructor(
    private readonly documents: DocumentRepository,
    private readonly storage: FileStorage,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(
    scope: WorkspaceScope,
    input: RequestUploadInput,
  ): Promise<Result<UploadTicket, DomainError>> {
    const size = validateSize(input.sizeBytes);
    if (size.isErr()) return err(size.unwrapErr());

    const documentId = DocumentId(this.ids.uuid());

    /**
     * The key embeds the owner. Not a security control — the scope predicate
     * is — but it makes an object's owner obvious when someone is staring at a
     * storage browser during an incident, and keeps prefixes naturally
     * partitioned.
     *
     * The client's filename never appears in the key: it is attacker
     * controlled, and path separators in it become directory traversal in
     * whatever tooling reads the bucket later.
     */
    const storageKey = `documents/${scope.subjectUserId}/${documentId}`;

    const document = Document.register({
      id: documentId,
      ownerId: scope.subjectUserId,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      storageKey,
      now: this.clock.now(),
    });

    if (document.isErr()) return err(document.unwrapErr());

    const presigned = await this.storage.presignUpload({
      key: storageKey,
      contentType: input.mimeType,
      contentLength: input.sizeBytes,
    });

    await this.documents.save(scope, document.unwrap());

    return ok({ documentId, uploadUrl: presigned.url, expiresAt: presigned.expiresAt });
  }
}

/**
 * Step two: the client says the upload finished.
 *
 * Verified against storage rather than trusted. A client that lies — or one
 * that crashed mid-PUT — would otherwise queue an extraction job for an object
 * that is absent or truncated, and the failure would surface in a worker log
 * instead of as a 409 the user can act on.
 */
@Injectable()
export class ConfirmUploadUseCase {
  constructor(
    private readonly documents: DocumentRepository,
    private readonly storage: FileStorage,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope, id: DocumentId): Promise<Result<Document, DomainError>> {
    const document = await this.documents.findById(scope, id);
    if (document === null) return err(new NotFoundError('Document', 'documents.not_found'));

    const head = await this.storage.head(document.storageKey);
    if (!head.exists) {
      return err(
        new ConflictError(
          'No file has been uploaded for this document yet',
          'documents.upload_missing',
        ),
      );
    }

    /**
     * The presigned URL pins Content-Length, so a mismatch means something
     * unexpected happened at the storage layer rather than a lying client.
     * Either way the declared size is what validation was performed against,
     * so a different object is not the one that was approved.
     */
    if (head.sizeBytes !== document.sizeBytes) {
      return err(
        new ValidationError(
          `Uploaded file is ${head.sizeBytes} bytes; ${document.sizeBytes} were declared`,
          'documents.size_mismatch',
        ),
      );
    }

    const confirmed = document.confirmUploaded(this.clock.now());
    if (confirmed.isErr()) return err(confirmed.unwrapErr());

    // Writes the row and the DocumentIngested event in one transaction; the
    // relay picks it up and the worker takes over from there.
    await this.documents.save(scope, document);
    return ok(document);
  }
}

@Injectable()
export class ListDocumentsUseCase {
  constructor(private readonly documents: DocumentRepository) {}

  execute(scope: WorkspaceScope, query: DocumentQuery): Promise<DocumentPage> {
    return this.documents.search(scope, query);
  }
}

@Injectable()
export class GetDocumentUseCase {
  constructor(private readonly documents: DocumentRepository) {}

  async execute(scope: WorkspaceScope, id: DocumentId): Promise<Result<Document, DomainError>> {
    const document = await this.documents.findById(scope, id);
    return document === null
      ? err(new NotFoundError('Document', 'documents.not_found'))
      : ok(document);
  }
}

@Injectable()
export class DownloadDocumentUseCase {
  constructor(
    private readonly documents: DocumentRepository,
    private readonly storage: FileStorage,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: DocumentId,
  ): Promise<Result<{ url: string; expiresAt: Date }, DomainError>> {
    // The scope check happens HERE, before a presigned URL exists. Once issued,
    // that URL is a bearer credential for the object — which is why it is
    // short-lived and why nothing hands one out without a scoped read first.
    const document = await this.documents.findById(scope, id);
    if (document === null) return err(new NotFoundError('Document', 'documents.not_found'));

    return ok(
      await this.storage.presignDownload({
        key: document.storageKey,
        filename: document.filename,
      }),
    );
  }
}

@Injectable()
export class DeleteDocumentUseCase {
  private readonly logger = new Logger(DeleteDocumentUseCase.name);

  constructor(
    private readonly documents: DocumentRepository,
    private readonly storage: FileStorage,
  ) {}

  async execute(scope: WorkspaceScope, id: DocumentId): Promise<Result<void, DomainError>> {
    const document = await this.documents.findById(scope, id);
    if (document === null) return err(new NotFoundError('Document', 'documents.not_found'));

    await this.documents.delete(scope, id);

    /**
     * Storage is cleaned up AFTER the row is gone, and a failure here is
     * logged rather than propagated. The two stores cannot be updated
     * atomically; if this ordering leaves an orphan object, that is wasted
     * bytes. The opposite ordering leaves a row pointing at a deleted file,
     * which is a broken document in the UI. Prefer the cheaper failure.
     */
    try {
      await this.storage.delete(document.storageKey);
    } catch (error) {
      this.logger.error(
        { err: error, storageKey: document.storageKey },
        'Deleted the document row but failed to remove the stored object',
      );
    }

    return ok(undefined);
  }
}

@Injectable()
export class RetryDocumentUseCase {
  constructor(
    private readonly documents: DocumentRepository,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope, id: DocumentId): Promise<Result<Document, DomainError>> {
    const document = await this.documents.findById(scope, id);
    if (document === null) return err(new NotFoundError('Document', 'documents.not_found'));

    // Records DocumentRetryRequested; saving writes it to the outbox, which
    // is what actually puts the stage back on the queue.
    const stage = document.retry(this.clock.now());
    if (stage.isErr()) return err(stage.unwrapErr());

    await this.documents.save(scope, document);
    return ok(document);
  }
}

/**
 * The worker's half of the pipeline.
 *
 * Lives in the application layer with the rest, not in the worker, so the
 * business rules are testable without a queue — and so the retry semantics are
 * defined once rather than duplicated in a job handler.
 *
 * Both stages are IDEMPOTENT. Delivery is at-least-once, so re-running EXTRACT
 * on a document already SUMMARISING must be a no-op, not a second extraction.
 */
@Injectable()
export class ProcessDocumentStageUseCase {
  private readonly logger = new Logger(ProcessDocumentStageUseCase.name);

  constructor(
    private readonly documents: DocumentRepository,
    private readonly storage: FileStorage,
    /**
     * Explicit token required. TypeScript records `ContentExtractor[]` in
     * `design:paramtypes` as plain `Array`, which Nest cannot map to a
     * provider — it fails at boot with "make sure that the argument Array at
     * index [2] is available". Same reason the health module injects its
     * probes this way.
     */
    @Inject(ContentExtractor) private readonly extractors: ContentExtractor[],
    private readonly summariser: DocumentSummariser,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    documentId: DocumentId;
    ownerId: UserId;
    stage: 'EXTRACT' | 'SUMMARISE';
    /** True when the queue will not try this job again after a failure. */
    finalAttempt: boolean;
  }): Promise<'done' | 'skipped' | 'failed'> {
    const document = await this.documents.findForWorker(input.documentId, input.ownerId);

    if (document === null) {
      // The document was deleted while the job sat in the queue. Not an error:
      // throwing would retry five times and then dead-letter a job whose
      // subject no longer exists.
      this.logger.warn({ documentId: input.documentId }, 'Job for a document that no longer exists');
      return 'skipped';
    }

    if (input.stage === 'EXTRACT') {
      if (document.status !== 'EXTRACTING') return 'skipped';
      return this.extract(document, input.finalAttempt);
    }

    if (document.status !== 'SUMMARISING') return 'skipped';
    return this.summarise(document, input.finalAttempt);
  }

  /**
   * A failure leaves the document in its stage status — so the queue's next
   * attempt picks it up — unless retrying cannot help or this was the last
   * attempt. Marking it FAILED any earlier made every automatic retry skip it.
   */
  private async extract(document: Document, finalAttempt: boolean): Promise<'done' | 'failed'> {
    try {
      const bytes = await this.storage.download(document.storageKey);
      const extractor = this.extractors.find((candidate) => candidate.supports(document.mimeType));

      if (extractor === undefined) {
        // Unreachable via the API — upload validation accepts only types with
        // an extractor. Reachable if that list and this one drift apart.
        throw new ExtractionFailed(`No extractor for ${document.mimeType}`, false);
      }

      const text = await extractor.extract(bytes, document.mimeType);
      document.completeExtraction({
        text,
        contentHash: createHash('sha256').update(bytes).digest('hex'),
        now: this.clock.now(),
      });
    } catch (error) {
      const known = error instanceof ExtractionFailed;
      const retryable = !known || error.retryable;

      // An encrypted PDF will still be encrypted in eighty seconds; only a
      // failure that could clear goes back to the queue.
      if (retryable && !finalAttempt) throw error;

      document.failStage('EXTRACT', known ? error.message : 'Could not read the file', this.clock.now());
      await this.documents.saveFromWorker(document);
      if (!known) this.logger.error({ err: error, documentId: document.id }, 'Extraction failed');
      return 'failed';
    }

    await this.documents.saveFromWorker(document);
    return 'done';
  }

  private async summarise(document: Document, finalAttempt: boolean): Promise<'done' | 'failed'> {
    if (!this.summariser.isAvailable) {
      // Not retryable: no amount of backoff conjures an API key.
      document.failStage('SUMMARISE', 'Summarisation is not configured on this deployment', this.clock.now());
      await this.documents.saveFromWorker(document);
      return 'failed';
    }

    try {
      const result = await this.summariser.summarise({
        filename: document.filename,
        text: document.extractedText ?? '',
      });
      document.completeSummary({ ...result, now: this.clock.now() });
    } catch (error) {
      // Rate limits and timeouts dominate here, and those do clear.
      if (!finalAttempt) throw error;

      document.failStage(
        'SUMMARISE',
        error instanceof Error ? error.message : 'Summarisation failed',
        this.clock.now(),
      );
      await this.documents.saveFromWorker(document);
      return 'failed';
    }

    await this.documents.saveFromWorker(document);
    return 'done';
  }
}
