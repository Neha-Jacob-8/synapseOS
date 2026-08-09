import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/**
 * Base class for the query DTO of any endpoint carrying
 * `@RequiresWorkspaceScope()`.
 *
 * These two parameters are read by `WorkspaceScopeGuard`, which runs long
 * before the validation pipe — so no controller ever binds them, and without
 * this class they look like stray input. The pipe runs with
 * `forbidNonWhitelisted: true`, so it rejected them outright: every list
 * request that named a subject came back 400, which is to say HR could not
 * read an employee's data through any endpoint that took a query DTO.
 *
 * Declaring them here fixes that once, keeps them in the OpenAPI spec where
 * the frontend can see them, and means the next scoped module inherits the
 * behaviour instead of rediscovering the bug.
 */
export class WorkspaceScopedQueryDto {
  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    description:
      'Whose workspace to read. Defaults to the caller. Only HR may name another user, ' +
      'only for an active employee, and every such read is audited.',
  })
  @IsOptional()
  @IsUUID()
  subjectUserId?: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: 1000,
    description:
      'Reason for elevated access, stored on the audit entry. Ignored when reading your ' +
      'own workspace.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  justification?: string;
}
