import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsArray, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { WorkspaceScopedQueryDto } from '../../../../../shared/auth';
import { DOCUMENT_STATUSES } from '../../../domain/document.entity';
import { MAX_FILE_BYTES, SUPPORTED_MIME_TYPES } from '../../../domain/file-type';

export class RequestUploadDto {
  @ApiProperty({ type: String, maxLength: 400, example: 'q3-handover.pdf' })
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  filename!: string;

  @ApiProperty({
    type: String,
    enum: SUPPORTED_MIME_TYPES,
    description:
      'Declared type. The server re-derives the real type by sniffing the bytes during ' +
      'extraction and fails the document if they disagree — this value only shapes the ' +
      'presigned URL.',
  })
  @IsIn(SUPPORTED_MIME_TYPES)
  mimeType!: (typeof SUPPORTED_MIME_TYPES)[number];

  @ApiProperty({
    type: Number,
    maximum: MAX_FILE_BYTES,
    description: 'Exact byte length. Signed into the upload URL, so the upload is rejected if it differs.',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_FILE_BYTES)
  sizeBytes!: number;
}

export class UploadTicketResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  documentId!: string;

  @ApiProperty({
    type: String,
    description:
      'PUT the file here directly, with the same Content-Type and Content-Length. Do not ' +
      'send an Authorization header — the signature is the authorization.',
  })
  uploadUrl!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: string;
}

export class ListDocumentsQueryDto extends WorkspaceScopedQueryDto {
  @ApiPropertyOptional({ type: String, isArray: true, enum: DOCUMENT_STATUSES })
  @IsOptional()
  // A single `?status=READY` arrives as a string, not an array.
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsIn(DOCUMENT_STATUSES, { each: true })
  @Type(() => String)
  status?: (typeof DOCUMENT_STATUSES)[number][];

  @ApiPropertyOptional({ type: String, description: 'Keyword match on filename and summary.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({ type: Number, default: 25, minimum: 1, maximum: 100 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @ApiPropertyOptional({ type: Number, default: 0, minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;
}

export class DocumentResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  ownerId!: string;

  @ApiProperty({ type: String })
  filename!: string;

  @ApiProperty({ type: String })
  mimeType!: string;

  @ApiProperty({ type: Number })
  sizeBytes!: number;

  @ApiProperty({
    type: String,
    enum: DOCUMENT_STATUSES,
    description:
      'Ingestion stage. AWAITING_UPLOAD until the bytes arrive, then EXTRACTING → ' +
      'SUMMARISING → READY. Poll while `isProcessing` is true.',
  })
  status!: string;

  @ApiProperty({ type: Boolean, description: 'The pipeline still owes this document work.' })
  isProcessing!: boolean;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Why the last stage failed, in language safe to show the user.',
  })
  failureReason!: string | null;

  @ApiProperty({ type: String, nullable: true })
  summary!: string | null;

  @ApiProperty({ type: String, isArray: true, nullable: true })
  keyPoints!: string[] | null;

  @ApiProperty({ type: Number, nullable: true })
  wordCount!: number | null;

  @ApiProperty({ type: String, format: 'date-time' })
  uploadedAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  readyAt!: string | null;
}

export class DocumentPageResponse {
  @ApiProperty({ type: () => DocumentResponse, isArray: true })
  items!: DocumentResponse[];

  @ApiProperty({ type: Number })
  total!: number;

  @ApiProperty({ type: Number })
  limit!: number;

  @ApiProperty({ type: Number })
  offset!: number;
}

export class DownloadUrlResponse {
  @ApiProperty({ type: String, description: 'Short-lived. Treat as a credential; do not log it.' })
  url!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: string;
}
