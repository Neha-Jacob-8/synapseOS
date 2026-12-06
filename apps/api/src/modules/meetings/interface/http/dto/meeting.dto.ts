import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { WorkspaceScopedQueryDto } from '../../../../../shared/auth';
import { TASK_PRIORITIES } from '../../../application/use-cases/meeting.use-cases';
import { ACTION_ITEM_STATUSES } from '../../../domain/action-item.entity';
import { MAX_AUDIO_BYTES, SUPPORTED_AUDIO_MIME_TYPES } from '../../../domain/audio-format';
import { MAX_TITLE_LENGTH, MEETING_STATUSES } from '../../../domain/meeting.entity';

export class RequestMeetingUploadDto {
  @ApiProperty({ type: String, maxLength: 400, example: 'weekly-sync-2026-11-30.m4a' })
  @IsString()
  @MinLength(1)
  @MaxLength(400)
  filename!: string;

  @ApiProperty({
    type: String,
    enum: SUPPORTED_AUDIO_MIME_TYPES,
    description:
      'Declared type; shapes the upload URL only. Video files are accepted and only their ' +
      'audio is used. A file that turns out not to contain readable audio fails transcription.',
  })
  @IsIn(SUPPORTED_AUDIO_MIME_TYPES)
  mimeType!: (typeof SUPPORTED_AUDIO_MIME_TYPES)[number];

  @ApiProperty({
    type: Number,
    maximum: MAX_AUDIO_BYTES,
    description: 'Exact byte length. Signed into the upload URL.',
  })
  @IsInt()
  @Min(1)
  @Max(MAX_AUDIO_BYTES)
  sizeBytes!: number;

  @ApiPropertyOptional({
    type: String,
    maxLength: MAX_TITLE_LENGTH,
    description: 'Defaults to the filename without its extension.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_TITLE_LENGTH)
  title?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    description: 'When the meeting took place, if different from the upload time.',
  })
  @IsOptional()
  @IsDateString()
  recordedAt?: string;

  @ApiPropertyOptional({
    type: String,
    example: 'en',
    description:
      'ISO-639-1 language code. Improves accuracy and speed; omit to let the model detect it.',
  })
  @IsOptional()
  @Matches(/^[a-z]{2,3}$/, { message: 'language must be an ISO-639-1 code such as "en"' })
  language?: string;
}

export class MeetingUploadTicketResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  meetingId!: string;

  @ApiProperty({
    type: String,
    description:
      'PUT the recording here directly, with the same Content-Type and Content-Length. No ' +
      'Authorization header — the signature is the authorization. Valid for one hour.',
  })
  uploadUrl!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: string;
}

export class UpdateMeetingDto {
  @ApiPropertyOptional({ type: String, maxLength: MAX_TITLE_LENGTH })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_TITLE_LENGTH)
  title?: string;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Send null to clear.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsDateString()
  recordedAt?: string | null;
}

export class ListMeetingsQueryDto extends WorkspaceScopedQueryDto {
  @ApiPropertyOptional({ type: String, isArray: true, enum: MEETING_STATUSES })
  @IsOptional()
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsIn(MEETING_STATUSES, { each: true })
  @Type(() => String)
  status?: (typeof MEETING_STATUSES)[number][];

  @ApiPropertyOptional({
    type: String,
    description: 'Matches the title. Use /search to search inside transcripts.',
  })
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

export class MeetingResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  ownerId!: string;

  @ApiProperty({ type: String })
  title!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  recordedAt!: string | null;

  @ApiProperty({ type: String })
  filename!: string;

  @ApiProperty({ type: String })
  mimeType!: string;

  @ApiProperty({ type: Number })
  sizeBytes!: number;

  @ApiProperty({
    type: String,
    enum: MEETING_STATUSES,
    description:
      'AWAITING_UPLOAD until the recording arrives, then TRANSCRIBING → SUMMARISING → READY. ' +
      'Poll while `isProcessing` is true; a long recording takes minutes. The transcript is ' +
      'readable from SUMMARISING onward, and stays readable if only the summary fails ' +
      '(FAILED_SUMMARY).',
  })
  status!: string;

  @ApiProperty({ type: Boolean })
  isProcessing!: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'Safe to show the user.' })
  failureReason!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The language hint given at upload.' })
  languageHint!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'As reported by the model.' })
  detectedLanguage!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  durationMs!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  segmentCount!: number | null;

  @ApiProperty({ type: Boolean, description: 'True once the transcript can be fetched.' })
  hasTranscript!: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'Null until the summary stage completes.' })
  summary!: string | null;

  @ApiProperty({ type: String, isArray: true, nullable: true })
  keyPoints!: string[] | null;

  @ApiProperty({ type: String, format: 'date-time' })
  uploadedAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  transcribedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  summarisedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true, description: 'Last manual transcript correction.' })
  transcriptEditedAt!: string | null;

  @ApiProperty({
    type: Boolean,
    description:
      'True when the transcript was corrected after the summary was written. Offer ' +
      'POST /meetings/{id}/regenerate-summary.',
  })
  summaryOutdated!: boolean;
}

export class MeetingPageResponse {
  @ApiProperty({ type: () => MeetingResponse, isArray: true })
  items!: MeetingResponse[];

  @ApiProperty({ type: Number })
  total!: number;

  @ApiProperty({ type: Number })
  limit!: number;

  @ApiProperty({ type: Number })
  offset!: number;
}

export class TranscriptSegmentResponse {
  @ApiProperty({ type: Number, description: 'The line number, from 0 — the address for corrections.' })
  position!: number;

  @ApiProperty({ type: Number, description: 'Milliseconds from the start of the recording.' })
  startMs!: number;

  @ApiProperty({ type: Number })
  endMs!: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Null when the transcription provider does not identify speakers.',
  })
  speaker!: string | null;

  @ApiProperty({ type: String })
  text!: string;

  @ApiProperty({ type: Boolean, description: 'True when a person corrected this line.' })
  edited!: boolean;

  @ApiProperty({ type: String, nullable: true, description: 'What transcription produced, when the line was corrected.' })
  originalText!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  editedAt!: string | null;
}

export class CorrectTranscriptLineDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 2_000, example: 'Sam will draft the rollback runbook by Friday.' })
  @IsString()
  @MinLength(1)
  @MaxLength(2_000)
  text!: string;
}

export class TranscriptResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  meetingId!: string;

  @ApiProperty({ type: String, nullable: true })
  detectedLanguage!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  durationMs!: number | null;

  @ApiProperty({ type: () => TranscriptSegmentResponse, isArray: true })
  segments!: TranscriptSegmentResponse[];
}

export class AudioUrlResponse {
  @ApiProperty({
    type: String,
    description: 'Short-lived. Usable as an <audio> source. Treat as a credential; do not log it.',
  })
  url!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: string;
}

export class ActionItemResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  meetingId!: string;

  @ApiProperty({ type: Number, description: 'Order within the meeting, from 0.' })
  position!: number;

  @ApiProperty({ type: String, description: 'The work, as proposed by the model.' })
  description!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The name the transcript attached to the work. Shown for context only: accepting the ' +
      'item always creates the task in the meeting owner\'s own workspace.',
  })
  assigneeName!: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'The deadline as said, e.g. "by Friday".' })
  dueHint!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Milliseconds into the recording where it was said, for jump-to-timestamp.',
  })
  sourceStartMs!: number | null;

  @ApiProperty({
    type: String,
    enum: ACTION_ITEM_STATUSES,
    description:
      'PROPOSED awaits a decision. ACCEPTED stays ACCEPTED even if the task is later deleted ' +
      '(taskId then becomes null). A DISCARDED item can still be accepted.',
  })
  status!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  taskId!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: string | null;
}

export class ActionItemListResponse {
  @ApiProperty({ type: () => ActionItemResponse, isArray: true })
  items!: ActionItemResponse[];
}

/** Every field optional: an empty body accepts the item as proposed. */
export class AcceptActionItemDto {
  @ApiPropertyOptional({
    type: String,
    maxLength: 200,
    description: 'Task title. Defaults to the action item text.',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    maxLength: 10_000,
    description: 'Task description. Defaults to where the item came from; null for none.',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @MaxLength(10_000)
  description?: string | null;

  @ApiPropertyOptional({ type: String, enum: TASK_PRIORITIES })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: (typeof TASK_PRIORITIES)[number];

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @IsDateString()
  dueAt?: string | null;
}
