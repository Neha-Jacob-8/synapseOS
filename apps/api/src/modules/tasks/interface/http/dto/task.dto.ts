import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsISO8601,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { WorkspaceScopedQueryDto } from '../../../../../shared/auth';
import { TASK_PRIORITIES, TASK_STATUSES } from '../../../domain/task.entity';

/**
 * NOTE: `ownerId` appears on NO request DTO in this file, and that is the
 * point. Ownership comes from the authorized `WorkspaceScope`, so "create a
 * task for someone else" is not expressible in the wire format — including
 * when the caller filling in these fields is an LLM (§3.1).
 *
 * Every `@ApiProperty` states its `type` explicitly; the spec generator runs
 * under esbuild, which does not emit the decorator metadata Swagger would
 * otherwise infer from.
 */

export class CreateTaskDto {
  @ApiProperty({ type: String, maxLength: 200, example: 'Draft the Q3 handover note' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 10_000 })
  @IsOptional()
  @IsString()
  @MaxLength(10_000)
  description?: string | null;

  @ApiPropertyOptional({ type: String, enum: TASK_PRIORITIES, default: 'MEDIUM' })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: (typeof TASK_PRIORITIES)[number];

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  @IsOptional()
  @IsISO8601()
  dueAt?: string | null;
}

export class UpdateTaskDto {
  @ApiPropertyOptional({ type: String, maxLength: 200 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: 10_000 })
  @IsOptional()
  @IsString()
  @MaxLength(10_000)
  description?: string | null;

  @ApiPropertyOptional({ type: String, enum: TASK_PRIORITIES })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: (typeof TASK_PRIORITIES)[number];

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Send null to clear the due date. Omit the field to leave it unchanged.',
  })
  @IsOptional()
  @IsISO8601()
  dueAt?: string | null;
}

export class ChangeTaskStatusDto {
  @ApiProperty({
    type: String,
    enum: TASK_STATUSES,
    description:
      'Legal transitions: TODO ↔ IN_PROGRESS, either to DONE or CANCELLED, DONE back to ' +
      'TODO/IN_PROGRESS, CANCELLED back to TODO. Anything else returns 409.',
  })
  @IsIn(TASK_STATUSES)
  status!: (typeof TASK_STATUSES)[number];
}

/**
 * Extends the scoped-query base, so `subjectUserId` and `justification` are
 * accepted and documented. The validation pipe runs with
 * `forbidNonWhitelisted`, so an endpoint that omits them rejects every
 * elevated-access request with a 400.
 */
export class ListTasksQueryDto extends WorkspaceScopedQueryDto {
  @ApiPropertyOptional({
    type: String,
    isArray: true,
    enum: TASK_STATUSES,
    description: 'Repeat the parameter for several values: ?status=TODO&status=IN_PROGRESS',
  })
  @IsOptional()
  // Express gives a bare string for one value and an array for several.
  // Without this, the single-value case — by far the most common — fails
  // `@IsArray()` and 400s.
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsIn(TASK_STATUSES, { each: true })
  @Type(() => String)
  status?: (typeof TASK_STATUSES)[number][];

  @ApiPropertyOptional({ type: String, isArray: true, enum: TASK_PRIORITIES })
  @IsOptional()
  @Transform(({ value }) => (Array.isArray(value) ? value : [value]))
  @IsArray()
  @IsIn(TASK_PRIORITIES, { each: true })
  @Type(() => String)
  priority?: (typeof TASK_PRIORITIES)[number][];

  @ApiPropertyOptional({ type: Boolean, description: 'Open tasks whose due date has passed.' })
  @IsOptional()
  @IsBoolean()
  overdueOnly?: boolean;

  @ApiPropertyOptional({ type: String, description: 'Keyword match on title and description.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @ApiPropertyOptional({
    type: String,
    enum: ['dueAt', 'priority', 'createdAt', 'updatedAt', 'title'],
    default: 'createdAt',
  })
  @IsOptional()
  @IsIn(['dueAt', 'priority', 'createdAt', 'updatedAt', 'title'])
  sortBy?: 'dueAt' | 'priority' | 'createdAt' | 'updatedAt' | 'title';

  @ApiPropertyOptional({ type: String, enum: ['asc', 'desc'], default: 'desc' })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  direction?: 'asc' | 'desc';

  // Capped server-side. An unbounded page size is a denial-of-service knob.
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

export class TaskResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  ownerId!: string;

  @ApiProperty({ type: String })
  title!: string;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: String, enum: TASK_STATUSES })
  status!: string;

  @ApiProperty({ type: String, enum: TASK_PRIORITIES })
  priority!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  dueAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  completedAt!: string | null;

  @ApiProperty({ type: Boolean, description: 'Open and past its due date.' })
  isOverdue!: boolean;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Set when the task was accepted from a meeting action item (Phase 6).',
  })
  createdFromActionItemId!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class TaskPageResponse {
  @ApiProperty({ type: () => TaskResponse, isArray: true })
  items!: TaskResponse[];

  @ApiProperty({ type: Number, description: 'Total matching the filter, ignoring pagination.' })
  total!: number;

  @ApiProperty({ type: Number })
  limit!: number;

  @ApiProperty({ type: Number })
  offset!: number;
}

export class TaskSummaryResponse {
  @ApiProperty({ type: Number })
  TODO!: number;

  @ApiProperty({ type: Number })
  IN_PROGRESS!: number;

  @ApiProperty({ type: Number })
  DONE!: number;

  @ApiProperty({ type: Number })
  CANCELLED!: number;
}
