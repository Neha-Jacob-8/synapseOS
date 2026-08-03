import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { UserId, ValidationError, isUuid } from '../../../../shared/kernel';
import { RequireCapability } from '../../../../shared/auth';
import { AuditQuery } from '../../application/ports/audit-query.port';
import { AuditEntryResponse } from './dto/audit.dto';

/**
 * The accountability trail (§3.1).
 *
 * Gated on `audit_log:read`, which ADMIN holds and HR does not — the party
 * whose elevated access is being recorded should not be the party reviewing
 * the record.
 *
 * Read-only, and it will stay that way. There is no endpoint to edit or delete
 * an entry, because a trail that can be corrected is not evidence.
 */
@ApiTags('audit')
@ApiBearerAuth('access-token')
@Controller({ path: 'audit', version: '1' })
export class AuditController {
  constructor(private readonly query: AuditQuery) {}

  @Get()
  @RequireCapability('audit_log:read')
  @ApiOperation({
    summary: 'List audit entries, newest first',
    description:
      'Every HR elevated-access grant appears here, along with account lifecycle events and ' +
      'detected refresh-token reuse. Entries never contain workspace content — only the fact ' +
      'that access happened, who by, and about whom.',
  })
  @ApiQuery({ name: 'subjectUserId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'actorUserId', required: false, format: 'uuid' })
  @ApiQuery({ name: 'before', required: false, description: 'ISO timestamp cursor.' })
  @ApiQuery({ name: 'limit', required: false, schema: { default: 50, maximum: 200 } })
  @ApiResponse({ status: 200, type: AuditEntryResponse, isArray: true })
  async list(
    @Query('subjectUserId') subjectUserId?: string,
    @Query('actorUserId') actorUserId?: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ): Promise<AuditEntryResponse[]> {
    const entries = await this.query.list({
      ...(subjectUserId === undefined ? {} : { subjectUserId: parseUserId(subjectUserId) }),
      ...(actorUserId === undefined ? {} : { actorUserId: parseUserId(actorUserId) }),
      ...(before === undefined ? {} : { before: parseTimestamp(before) }),
      limit: parseLimit(limit),
    });

    return entries.map((entry) => ({
      id: entry.id,
      action: entry.action,
      actorUserId: entry.actorUserId,
      actorDisplayName: entry.actorDisplayName,
      subjectUserId: entry.subjectUserId,
      subjectDisplayName: entry.subjectDisplayName,
      justification: entry.justification,
      correlationId: entry.correlationId,
      occurredAt: entry.occurredAt.toISOString(),
    }));
  }
}

const parseUserId = (value: string): UserId => {
  if (!isUuid(value)) {
    throw new ValidationError('Expected a UUID', 'request.invalid_user_id');
  }
  return UserId(value);
};

const parseTimestamp = (value: string): Date => {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError('before must be an ISO timestamp', 'request.invalid_cursor');
  }
  return parsed;
};

/** Capped server-side: an unbounded limit is a denial-of-service parameter. */
const parseLimit = (value: string | undefined): number => {
  if (value === undefined) return 50;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ValidationError('limit must be a positive integer', 'request.invalid_limit');
  }
  return Math.min(parsed, 200);
};
