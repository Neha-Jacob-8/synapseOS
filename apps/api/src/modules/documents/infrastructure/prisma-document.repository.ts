import { Injectable } from '@nestjs/common';
import { Prisma, type Document as DocumentRow } from '@prisma/client';
import { DocumentId, UserId, type WorkspaceScope } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { RequestContextService } from '../../../shared/request-context/request-context.module';
import { Document } from '../domain/document.entity';
import {
  DocumentRepository,
  type DocumentPage,
  type DocumentQuery,
} from '../application/ports/document.ports';

const toDocument = (row: DocumentRow): Document =>
  Document.fromSnapshot({
    id: DocumentId(row.id),
    ownerId: UserId(row.ownerId),
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    storageKey: row.storageKey,
    contentHash: row.contentHash,
    status: row.status,
    failureReason: row.failureReason,
    extractedText: row.extractedText,
    wordCount: row.wordCount,
    summary: row.summary,
    keyPoints: (row.keyPoints as string[] | null) ?? null,
    uploadedAt: row.uploadedAt,
    readyAt: row.readyAt,
  });

@Injectable()
export class PrismaDocumentRepository extends DocumentRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContextService,
  ) {
    super();
  }

  /** The scope predicate, written once — see the note in PrismaTaskRepository. */
  private owned(scope: WorkspaceScope): { ownerId: string } {
    return { ownerId: scope.subjectUserId };
  }

  async findById(scope: WorkspaceScope, id: DocumentId): Promise<Document | null> {
    const row = await this.prisma.document.findFirst({ where: { id, ...this.owned(scope) } });
    return row === null ? null : toDocument(row);
  }

  async search(scope: WorkspaceScope, query: DocumentQuery): Promise<DocumentPage> {
    const where: Prisma.DocumentWhereInput = {
      ...this.owned(scope),
      ...(query.status === undefined ? {} : { status: { in: [...query.status] } }),
      ...(query.search === undefined || query.search.trim() === ''
        ? {}
        : {
            OR: [
              { filename: { contains: query.search, mode: 'insensitive' } },
              { summary: { contains: query.search, mode: 'insensitive' } },
            ],
          }),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.document.findMany({
        where,
        orderBy: { uploadedAt: 'desc' },
        take: query.limit,
        skip: query.offset,
        /**
         * `extractedText` is deliberately excluded from listings. It can be
         * megabytes per row, and a page of 25 would move tens of megabytes to
         * render a list that shows a filename and a summary.
         */
        omit: { extractedText: true },
      }),
      this.prisma.document.count({ where }),
    ]);

    return { items: items.map((row) => toDocument({ ...row, extractedText: null })), total };
  }

  async save(scope: WorkspaceScope, document: Document): Promise<void> {
    await this.persist(document, scope.subjectUserId);
  }

  /**
   * The worker's write path. Same persistence, no request scope — the owner
   * came from the job payload and `findForWorker` already matched on it.
   */
  async saveFromWorker(document: Document): Promise<void> {
    await this.persist(document, document.ownerId);
  }

  private async persist(document: Document, ownerId: string): Promise<void> {
    const events = document.pullEvents();

    const data = {
      status: document.status,
      failureReason: document.failureReason,
      contentHash: document.contentHash,
      extractedText: document.extractedText,
      wordCount: document.wordCount,
      summary: document.summary,
      keyPoints: (document.keyPoints ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      readyAt: document.readyAt,
    };

    await this.prisma.$transaction(async (tx) => {
      await tx.document.upsert({
        where: { id: document.id },
        create: {
          id: document.id,
          ownerId,
          filename: document.filename,
          mimeType: document.mimeType,
          sizeBytes: document.sizeBytes,
          storageKey: document.storageKey,
          uploadedAt: document.uploadedAt,
          ...data,
        },
        update: data,
      });

      // Events and the row commit together, or neither does (§3.2).
      if (events.length > 0) {
        await tx.outboxEvent.createMany({
          data: events.map((event) => ({
            eventName: event.eventName,
            aggregateType: 'Document',
            aggregateId: document.id,
            payload: JSON.parse(JSON.stringify(event)) as Prisma.InputJsonValue,
            correlationId: this.context.correlationId ?? null,
            occurredAt: event.occurredAt,
          })),
        });
      }
    });
  }

  /** Deletes the row and notifies the search index in one transaction. */
  async delete(scope: WorkspaceScope, id: DocumentId): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.document.deleteMany({
        where: { id, ownerId: scope.subjectUserId },
      });
      if (count === 0) return false;

      await tx.outboxEvent.create({
        data: {
          eventName: 'documents.deleted',
          aggregateType: 'Document',
          aggregateId: id,
          payload: { documentId: id, ownerId: scope.subjectUserId },
          correlationId: this.context.correlationId ?? null,
        },
      });
      return true;
    });
  }

  async findForWorker(id: DocumentId, ownerId: UserId): Promise<Document | null> {
    // Still (id, owner). A worker has no guard-issued scope, but the predicate
    // it queries with is identical — only the source of the owner differs.
    const row = await this.prisma.document.findFirst({ where: { id, ownerId } });
    return row === null ? null : toDocument(row);
  }
}
