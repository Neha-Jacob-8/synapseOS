import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditTrail, type AuditRecord, type ElevatedAccessRecord } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { RequestContextService } from '../../../shared/request-context/request-context.module';

/**
 * The append-only accountability record (§3.1).
 *
 * There is no update and no delete path here, and there will not be one. An
 * audit entry that can be rewritten is not evidence of anything; retention is
 * handled by archival in Phase 10, not by mutating rows.
 */
@Injectable()
export class PrismaAuditTrail extends AuditTrail {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContextService,
  ) {
    super();
  }

  /**
   * The one audit write that GATES the operation it records.
   *
   * `WorkspaceScope.authorize` awaits this and denies access if it rejects, so
   * this must not swallow errors — an elevated read that proceeds after a
   * failed audit write is unrecorded access to someone else's workspace.
   */
  async recordElevatedAccess(record: ElevatedAccessRecord): Promise<void> {
    await this.prisma.auditEntry.create({
      data: {
        action: 'WORKSPACE_ELEVATED_ACCESS',
        actorUserId: record.actorUserId,
        subjectUserId: record.subjectUserId,
        justification: record.justification ?? null,
        correlationId: this.context.correlationId ?? null,
      },
    });
  }

  async record(entry: AuditRecord): Promise<void> {
    await this.prisma.auditEntry.create({
      data: {
        action: entry.action,
        actorUserId: entry.actorUserId,
        subjectUserId: entry.subjectUserId ?? null,
        correlationId: this.context.correlationId ?? null,
        metadata: (entry.metadata ?? null) as Prisma.InputJsonValue,
      },
    });
  }
}
