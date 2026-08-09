import { Module } from '@nestjs/common';
import { ContentExtractor, DocumentRepository, DocumentSummariser } from './application/ports/document.ports';
import {
  ConfirmUploadUseCase,
  DeleteDocumentUseCase,
  DownloadDocumentUseCase,
  GetDocumentUseCase,
  ListDocumentsUseCase,
  ProcessDocumentStageUseCase,
  RequestUploadUseCase,
  RetryDocumentUseCase,
} from './application/use-cases/document.use-cases';
import { ClaudeDocumentSummariser } from './infrastructure/claude-summariser';
import { DocxExtractor, PdfExtractor, PlainTextExtractor } from './infrastructure/content-extractors';
import { DocumentIngestionWorker } from './infrastructure/document-ingestion.worker';
import { PrismaDocumentRepository } from './infrastructure/prisma-document.repository';
import { DocumentsController } from './interface/http/documents.controller';

/**
 * Documents (Phase 4), following the reference module.
 *
 * The extractor list is assembled here and injected as `ContentExtractor[]`.
 * Supporting a new format is one class plus one line in this array — no use
 * case changes, because the pipeline asks "which of you handles this type?"
 * rather than switching on it.
 */
@Module({
  controllers: [DocumentsController],
  providers: [
    { provide: DocumentRepository, useClass: PrismaDocumentRepository },
    { provide: DocumentSummariser, useClass: ClaudeDocumentSummariser },

    PdfExtractor,
    DocxExtractor,
    PlainTextExtractor,
    {
      provide: ContentExtractor,
      useFactory: (...extractors: ContentExtractor[]) => extractors,
      inject: [PdfExtractor, DocxExtractor, PlainTextExtractor],
    },

    RequestUploadUseCase,
    ConfirmUploadUseCase,
    ListDocumentsUseCase,
    GetDocumentUseCase,
    DownloadDocumentUseCase,
    DeleteDocumentUseCase,
    RetryDocumentUseCase,
    ProcessDocumentStageUseCase,

    DocumentIngestionWorker,
  ],
  exports: [ListDocumentsUseCase, GetDocumentUseCase],
})
export class DocumentsModule {}
