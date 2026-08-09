import { type DocumentId, type UserId, type WorkspaceScope } from '../../../../shared/kernel';
import type { Document, DocumentStatus } from '../../domain/document.entity';

export interface DocumentQuery {
  readonly status?: readonly DocumentStatus[];
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
}

export interface DocumentPage {
  readonly items: readonly Document[];
  readonly total: number;
}

/**
 * Persistence port — scope-first, exactly as `TaskRepository` is, and for the
 * same reason (§3.1). See docs/architecture/reference-module.md §3.
 */
export abstract class DocumentRepository {
  abstract findById(scope: WorkspaceScope, id: DocumentId): Promise<Document | null>;
  abstract search(scope: WorkspaceScope, query: DocumentQuery): Promise<DocumentPage>;
  abstract save(scope: WorkspaceScope, document: Document): Promise<void>;
  abstract delete(scope: WorkspaceScope, id: DocumentId): Promise<boolean>;

  /**
   * The worker's read path.
   *
   * A background job has no HTTP request and therefore no scope from a guard.
   * It gets the owner from the job payload and this method rebuilds the same
   * predicate — so even off the request path, a document is only ever loaded
   * by (id, owner). The scope-first rule holds; only its source changes.
   */
  abstract findForWorker(id: DocumentId, ownerId: UserId): Promise<Document | null>;

  /** Same reasoning as `findForWorker`. */
  abstract saveFromWorker(document: Document): Promise<void>;
}

/**
 * Text extraction, one adapter per format.
 *
 * Behind a port because the implementations are third-party parsers with very
 * different failure modes — an encrypted PDF, a corrupt DOCX, a 300 MB scan of
 * images with no text layer. Keeping them here means the use case handles one
 * `ExtractionFailed`, not three libraries' exception types.
 */
export abstract class ContentExtractor {
  /** True when this adapter handles that MIME type. */
  abstract supports(mimeType: string): boolean;

  /**
   * Returns the plain text. Throws `ExtractionFailed` for anything the caller
   * should surface to the user rather than retry blindly.
   */
  abstract extract(bytes: Buffer, mimeType: string): Promise<string>;
}

export class ExtractionFailed extends Error {
  constructor(
    message: string,
    /**
     * False for an encrypted PDF or a scan with no text layer: retrying cannot
     * help, and five attempts with exponential backoff just delays telling the
     * user something they need to act on.
     */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ExtractionFailed';
  }
}

export interface DocumentSummary {
  readonly summary: string;
  readonly keyPoints: string[];
}

/**
 * LLM summarisation.
 *
 * A port so the model is swappable and so tests do not make network calls —
 * and so the whole feature can degrade to unavailable when no API key is
 * configured, rather than the app refusing to boot.
 */
export abstract class DocumentSummariser {
  abstract get isAvailable(): boolean;
  abstract summarise(input: {
    filename: string;
    text: string;
  }): Promise<DocumentSummary>;
}
