import { Injectable } from '@nestjs/common';
import { UserId } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import {
  AuditQuery,
  type AuditEntryView,
  type AuditQueryFilter,
} from '../application/ports/audit-query.port';

@Injectable()
export class PrismaAuditQuery extends AuditQuery {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async list(filter: AuditQueryFilter): Promise<readonly AuditEntryView[]> {
    const rows = await this.prisma.auditEntry.findMany({
      where: {
        ...(filter.subjectUserId === undefined ? {} : { subjectUserId: filter.subjectUserId }),
        ...(filter.actorUserId === undefined ? {} : { actorUserId: filter.actorUserId }),
        ...(filter.before === undefined ? {} : { occurredAt: { lt: filter.before } }),
      },
      orderBy: { occurredAt: 'desc' },
      take: filter.limit,
      include: {
        actor: { select: { displayName: true } },
        subject: { select: { displayName: true } },
      },
    });

    return rows.map((row) => ({
      id: row.id,
      action: row.action,
      actorUserId: UserId(row.actorUserId),
      actorDisplayName: row.actor.displayName,
      subjectUserId: row.subjectUserId === null ? null : UserId(row.subjectUserId),
      subjectDisplayName: row.subject?.displayName ?? null,
      justification: row.justification,
      correlationId: row.correlationId,
      occurredAt: row.occurredAt,
    }));
  }
}
