import { Injectable } from '@nestjs/common';
import type { ActionItem as ActionItemRow } from '@prisma/client';
import {
  ActionItemId,
  MeetingId,
  TaskId,
  UserId,
  type WorkspaceScope,
} from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { RequestContextService } from '../../../shared/request-context/request-context.module';
import { ActionItem } from '../domain/action-item.entity';
import { ActionItemRepository } from '../application/ports/meeting.ports';

const toActionItem = (row: ActionItemRow): ActionItem =>
  ActionItem.fromSnapshot({
    id: ActionItemId(row.id),
    meetingId: MeetingId(row.meetingId),
    ownerId: UserId(row.ownerId),
    position: row.position,
    description: row.description,
    assigneeName: row.assigneeName,
    dueHint: row.dueHint,
    sourceStartMs: row.sourceStartMs,
    status: row.status,
    taskId: row.taskId === null ? null : TaskId(row.taskId),
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  });

/**
 * Every query carries the owner predicate on the item row itself (§1.3
 * invariant 4) and the meeting id, so an item is reachable only through a
 * meeting in the caller's scope.
 */
@Injectable()
export class PrismaActionItemRepository extends ActionItemRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContextService,
  ) {
    super();
  }

  async listForMeeting(
    scope: WorkspaceScope,
    meetingId: MeetingId,
  ): Promise<readonly ActionItem[] | null> {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id: meetingId, ownerId: scope.subjectUserId },
      select: { id: true },
    });
    if (meeting === null) return null;

    const rows = await this.prisma.actionItem.findMany({
      where: { meetingId, ownerId: scope.subjectUserId },
      orderBy: { position: 'asc' },
    });
    return rows.map(toActionItem);
  }

  async findById(
    scope: WorkspaceScope,
    meetingId: MeetingId,
    id: ActionItemId,
  ): Promise<ActionItem | null> {
    const row = await this.prisma.actionItem.findFirst({
      where: { id, meetingId, ownerId: scope.subjectUserId },
    });
    return row === null ? null : toActionItem(row);
  }

  /**
   * Only the decision changes after creation; the proposal itself is a record.
   * The resolution event rides in the same transaction — the dashboard counts
   * undecided items, and a count that can disagree with the rows is wrong.
   */
  async save(scope: WorkspaceScope, item: ActionItem): Promise<void> {
    item.pullEvents();
    await this.prisma.$transaction([
      this.prisma.actionItem.updateMany({
        where: { id: item.id, ownerId: scope.subjectUserId },
        data: { status: item.status, taskId: item.taskId, resolvedAt: item.resolvedAt },
      }),
      this.prisma.outboxEvent.create({
        data: {
          eventName: 'meetings.action_item_resolved',
          aggregateType: 'Meeting',
          aggregateId: item.meetingId,
          payload: { meetingId: item.meetingId, actionItemId: item.id, ownerId: scope.subjectUserId },
          correlationId: this.context.correlationId ?? null,
        },
      }),
    ]);
  }
}
