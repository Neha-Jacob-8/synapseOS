import { beforeEach, describe, expect, it } from 'vitest';
import { DocumentId, FileStorage, FixedClock, UserId, type DomainEvent } from '../../../shared/kernel';
import { Document } from '../domain/document.entity';
import {
  ContentExtractor,
  DocumentRepository,
  DocumentSummariser,
  ExtractionFailed,
  type DocumentPage,
  type DocumentSummary,
} from './ports/document.ports';
import { ProcessDocumentStageUseCase } from './use-cases/document.use-cases';

const OWNER = UserId('44444444-4444-4444-8444-444444444444');
const DOCUMENT = DocumentId('11111111-1111-4111-8111-111111111111');
const NOW = new Date('2026-12-02T10:00:00.000Z');

/** Only the worker path is exercised here; the HTTP paths are covered by integration tests. */
class InMemoryDocumentRepository extends DocumentRepository {
  readonly rows = new Map<string, Document>();
  readonly events: DomainEvent[] = [];

  async findForWorker(id: DocumentId, ownerId: UserId): Promise<Document | null> {
    const document = this.rows.get(id);
    return document !== undefined && document.ownerId === ownerId ? document : null;
  }

  async saveFromWorker(document: Document): Promise<void> {
    this.events.push(...document.pullEvents());
    this.rows.set(document.id, document);
  }

  findById(): Promise<Document | null> {
    throw new Error('not used');
  }
  search(): Promise<DocumentPage> {
    throw new Error('not used');
  }
  save(): Promise<void> {
    throw new Error('not used');
  }
  delete(): Promise<boolean> {
    throw new Error('not used');
  }
}

class FakeStorage extends FileStorage {
  async download(): Promise<Buffer> {
    return Buffer.from('Quarterly plan: ship billing, hire two engineers.');
  }
  presignUpload(): never {
    throw new Error('not used');
  }
  presignDownload(): never {
    throw new Error('not used');
  }
  downloadToFile(): never {
    throw new Error('not used');
  }
  head(): never {
    throw new Error('not used');
  }
  delete(): never {
    throw new Error('not used');
  }
}

class FakeExtractor extends ContentExtractor {
  outcome: string | Error = 'Quarterly plan: ship billing, hire two engineers.';

  supports(): boolean {
    return true;
  }
  async extract(): Promise<string> {
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

class FakeSummariser extends DocumentSummariser {
  available = true;
  outcome: DocumentSummary | Error = { summary: 'A quarterly plan.', keyPoints: ['Ship billing'] };

  get isAvailable(): boolean {
    return this.available;
  }
  async summarise(): Promise<DocumentSummary> {
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

describe('ProcessDocumentStageUseCase', () => {
  let documents: InMemoryDocumentRepository;
  let extractor: FakeExtractor;
  let summariser: FakeSummariser;
  let process: ProcessDocumentStageUseCase;

  const seed = (): Document => {
    const document = Document.register({
      id: DOCUMENT,
      ownerId: OWNER,
      filename: 'plan.txt',
      mimeType: 'text/plain',
      sizeBytes: 100,
      storageKey: 'documents/plan.txt',
      now: NOW,
    }).unwrap();
    document.confirmUploaded(NOW).unwrap();
    document.pullEvents();
    documents.rows.set(document.id, document);
    return document;
  };

  const run = (stage: 'EXTRACT' | 'SUMMARISE', finalAttempt = false) =>
    process.execute({ documentId: DOCUMENT, ownerId: OWNER, stage, finalAttempt });

  beforeEach(() => {
    documents = new InMemoryDocumentRepository();
    extractor = new FakeExtractor();
    summariser = new FakeSummariser();
    process = new ProcessDocumentStageUseCase(
      documents,
      new FakeStorage(),
      [extractor],
      summariser,
      new FixedClock(NOW),
    );
  });

  it('runs both stages to READY', async () => {
    seed();
    expect(await run('EXTRACT')).toBe('done');
    expect(await run('SUMMARISE')).toBe('done');
    expect(documents.rows.get(DOCUMENT)?.status).toBe('READY');
  });

  describe('a retryable failure', () => {
    it('stays in its stage while the queue still has attempts, so the next one runs', async () => {
      seed();
      extractor.outcome = new ExtractionFailed('Storage timed out', true);

      await expect(run('EXTRACT')).rejects.toThrow('Storage timed out');
      expect(documents.rows.get(DOCUMENT)?.status).toBe('EXTRACTING');

      // The regression: the old code marked it FAILED here, so this attempt
      // returned 'skipped' and the document never recovered.
      extractor.outcome = 'Recovered text';
      expect(await run('EXTRACT')).toBe('done');
      expect(documents.rows.get(DOCUMENT)?.status).toBe('SUMMARISING');
    });

    it('fails the document on the final attempt instead of throwing again', async () => {
      seed();
      extractor.outcome = new ExtractionFailed('Storage timed out', true);

      expect(await run('EXTRACT', true)).toBe('failed');
      expect(documents.rows.get(DOCUMENT)).toMatchObject({
        status: 'FAILED_EXTRACTION',
        failureReason: 'Storage timed out',
      });
    });

    it('treats a summary error the same way', async () => {
      seed();
      await run('EXTRACT');
      summariser.outcome = new Error('Rate limited');

      await expect(run('SUMMARISE')).rejects.toThrow('Rate limited');
      expect(documents.rows.get(DOCUMENT)?.status).toBe('SUMMARISING');

      expect(await run('SUMMARISE', true)).toBe('failed');
      expect(documents.rows.get(DOCUMENT)?.status).toBe('FAILED_SUMMARY');
    });
  });

  it('fails a permanent extraction error at once, without retrying', async () => {
    seed();
    extractor.outcome = new ExtractionFailed('This PDF is password-protected', false);

    expect(await run('EXTRACT')).toBe('failed');
    expect(documents.rows.get(DOCUMENT)?.status).toBe('FAILED_EXTRACTION');
  });

  it('fails summarisation at once when no summariser is configured', async () => {
    seed();
    await run('EXTRACT');
    summariser.available = false;

    expect(await run('SUMMARISE')).toBe('failed');
    expect(documents.rows.get(DOCUMENT)?.failureReason).toMatch(/not configured/);
  });

  it('skips a stage the document is no longer in, so redelivery is harmless', async () => {
    seed();
    await run('EXTRACT');
    expect(await run('EXTRACT')).toBe('skipped');
  });
});

describe('Document.retry', () => {
  const failed = (stage: 'EXTRACT' | 'SUMMARISE'): Document => {
    const document = Document.register({
      id: DOCUMENT,
      ownerId: OWNER,
      filename: 'plan.txt',
      mimeType: 'text/plain',
      sizeBytes: 100,
      storageKey: 'documents/plan.txt',
      now: NOW,
    }).unwrap();
    document.confirmUploaded(NOW).unwrap();
    if (stage === 'SUMMARISE') {
      document.completeExtraction({ text: 'text', contentHash: 'hash', now: NOW });
    }
    document.failStage(stage, 'boom', NOW);
    document.pullEvents();
    return document;
  };

  it.each(['EXTRACT', 'SUMMARISE'] as const)(
    'records a retry event for the failed %s stage, so a job is actually queued',
    (stage) => {
      const document = failed(stage);

      expect(document.retry(NOW).unwrap()).toBe(stage);
      expect(document.status).toBe(stage === 'EXTRACT' ? 'EXTRACTING' : 'SUMMARISING');
      expect(document.failureReason).toBeNull();

      const events = document.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ eventName: 'documents.retry_requested', stage });
    },
  );
});
