import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { DocumentId, ValidationError, isUuid, type WorkspaceScope } from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import type { Document } from '../../domain/document.entity';
import {
  ConfirmUploadUseCase,
  DeleteDocumentUseCase,
  DownloadDocumentUseCase,
  GetDocumentUseCase,
  ListDocumentsUseCase,
  RequestUploadUseCase,
  RetryDocumentUseCase,
} from '../../application/use-cases/document.use-cases';
import {
  DocumentPageResponse,
  DocumentResponse,
  DownloadUrlResponse,
  ListDocumentsQueryDto,
  RequestUploadDto,
  UploadTicketResponse,
} from './dto/document.dto';

/**
 * Documents.
 *
 * Upload is TWO steps, and deliberately so. `POST /documents/upload-url`
 * creates the row and returns a presigned URL; the browser PUTs the bytes
 * straight to object storage; `POST /documents/{id}/confirm` verifies the
 * object landed and starts the pipeline. The API never carries the file — a
 * 50 MB body would occupy a Node process for the whole transfer to no benefit.
 *
 * Every route is scoped, so HR reading an employee's documents works exactly as
 * it does for tasks, and writes the same audit entry.
 */
@ApiTags('documents')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'documents', version: '1' })
export class DocumentsController {
  constructor(
    private readonly requestUpload: RequestUploadUseCase,
    private readonly confirmUpload: ConfirmUploadUseCase,
    private readonly listDocuments: ListDocumentsUseCase,
    private readonly getDocument: GetDocumentUseCase,
    private readonly downloadDocument: DownloadDocumentUseCase,
    private readonly deleteDocument: DeleteDocumentUseCase,
    private readonly retryDocument: RetryDocumentUseCase,
  ) {}

  @Post('upload-url')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Step 1 — reserve a document and get an upload URL',
    description:
      'Creates the record in AWAITING_UPLOAD and returns a short-lived presigned PUT URL. ' +
      'Content-Type and Content-Length are signed in, so the upload must match what was ' +
      'declared here.',
  })
  @ApiResponse({ status: 201, type: UploadTicketResponse })
  @ApiResponse({ status: 400, description: 'Unsupported type, or the file exceeds the size limit.' })
  async upload(
    @Scope() scope: WorkspaceScope,
    @Body() body: RequestUploadDto,
  ): Promise<UploadTicketResponse> {
    const result = await this.requestUpload.execute(scope, {
      filename: body.filename,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
    });

    if (result.isErr()) throw result.unwrapErr();

    const ticket = result.unwrap();
    return {
      documentId: ticket.documentId,
      uploadUrl: ticket.uploadUrl,
      expiresAt: ticket.expiresAt.toISOString(),
    };
  }

  @Post(':documentId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'documentId', format: 'uuid' })
  @ApiOperation({
    summary: 'Step 2 — confirm the upload and start processing',
    description:
      'Verifies with the storage layer that the object exists and matches the declared ' +
      'size, then queues extraction. Poll the document until `isProcessing` is false.',
  })
  @ApiResponse({ status: 200, type: DocumentResponse })
  @ApiResponse({ status: 409, description: 'No file was uploaded, or it was already confirmed.' })
  async confirm(
    @Scope() scope: WorkspaceScope,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    const result = await this.confirmUpload.execute(scope, parseDocumentId(documentId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get()
  @ApiOperation({ summary: 'List documents' })
  @ApiResponse({ status: 200, type: DocumentPageResponse })
  async list(
    @Scope() scope: WorkspaceScope,
    @Query() query: ListDocumentsQueryDto,
  ): Promise<DocumentPageResponse> {
    const limit = query.limit ?? 25;
    const offset = query.offset ?? 0;

    const page = await this.listDocuments.execute(scope, {
      ...(query.status === undefined ? {} : { status: query.status }),
      ...(query.search === undefined ? {} : { search: query.search }),
      limit,
      offset,
    });

    return { items: page.items.map(toResponse), total: page.total, limit, offset };
  }

  @Get(':documentId')
  @ApiParam({ name: 'documentId', format: 'uuid' })
  @ApiOperation({ summary: 'Fetch one document, including its summary once ready' })
  @ApiResponse({ status: 200, type: DocumentResponse })
  @ApiResponse({ status: 404, description: 'No such document in this workspace.' })
  async get(
    @Scope() scope: WorkspaceScope,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    const result = await this.getDocument.execute(scope, parseDocumentId(documentId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Get(':documentId/download-url')
  @ApiParam({ name: 'documentId', format: 'uuid' })
  @ApiOperation({
    summary: 'Get a short-lived download URL',
    description:
      'The scope check happens here, before the URL exists. Once issued the URL is itself ' +
      'the credential for that object, so it is short-lived and must not be logged or shared.',
  })
  @ApiResponse({ status: 200, type: DownloadUrlResponse })
  async download(
    @Scope() scope: WorkspaceScope,
    @Param('documentId') documentId: string,
  ): Promise<DownloadUrlResponse> {
    const result = await this.downloadDocument.execute(scope, parseDocumentId(documentId));
    if (result.isErr()) throw result.unwrapErr();

    const link = result.unwrap();
    return { url: link.url, expiresAt: link.expiresAt.toISOString() };
  }

  @Post(':documentId/retry')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'documentId', format: 'uuid' })
  @ApiOperation({
    summary: 'Re-run the failed stage',
    description:
      'Resumes from the last durable point: a failed summary re-runs summarisation only, ' +
      'keeping the extracted text.',
  })
  @ApiResponse({ status: 200, type: DocumentResponse })
  @ApiResponse({ status: 409, description: 'The document has not failed.' })
  async retry(
    @Scope() scope: WorkspaceScope,
    @Param('documentId') documentId: string,
  ): Promise<DocumentResponse> {
    const result = await this.retryDocument.execute(scope, parseDocumentId(documentId));
    if (result.isErr()) throw result.unwrapErr();
    return toResponse(result.unwrap());
  }

  @Delete(':documentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'documentId', format: 'uuid' })
  @ApiOperation({ summary: 'Delete a document and its stored file' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(
    @Scope() scope: WorkspaceScope,
    @Param('documentId') documentId: string,
  ): Promise<void> {
    const result = await this.deleteDocument.execute(scope, parseDocumentId(documentId));
    if (result.isErr()) throw result.unwrapErr();
  }
}

const parseDocumentId = (value: string): DocumentId => {
  if (!isUuid(value)) {
    throw new ValidationError('documentId must be a UUID', 'request.invalid_document_id');
  }
  return DocumentId(value);
};

/**
 * `extractedText` is never returned. It can be megabytes, no screen shows it,
 * and Phase 5 searches it server-side — sending it would be the largest payload
 * in the API for the benefit of nobody.
 */
const toResponse = (document: Document): DocumentResponse => ({
  id: document.id,
  ownerId: document.ownerId,
  filename: document.filename,
  mimeType: document.mimeType,
  sizeBytes: document.sizeBytes,
  status: document.status,
  isProcessing: document.isProcessing,
  failureReason: document.failureReason,
  summary: document.summary,
  keyPoints: document.keyPoints,
  wordCount: document.wordCount,
  uploadedAt: document.uploadedAt.toISOString(),
  readyAt: document.readyAt?.toISOString() ?? null,
});
