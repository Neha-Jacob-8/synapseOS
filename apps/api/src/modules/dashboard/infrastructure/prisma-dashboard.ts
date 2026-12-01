import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import type { DashboardData, ProjectedTask, Recommendation } from '../domain/dashboard';
import { DashboardSource, DashboardStore, type StoredSnapshot } from '../application/dashboard.ports';

/** Open tasks kept in the projection. Past this, the dashboard is not where you triage. */
const OPEN_TASK_CAP = 200;
const RECENT = 5;
const DAY = 24 * 60 * 60 * 1000;

/**
 * Reads the source tables to build a projection — the same arrangement as the
 * search index: a projection worker reads what other modules own, and owns
 * only what it writes. Every query is by owner.
 */
@Injectable()
export class PrismaDashboardSource extends DashboardSource {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async compute(ownerId: string, now: Date): Promise<DashboardData> {
    const [
      openTasks,
      openTaskCount,
      completions,
      meetings,
      documents,
      undecided,
      undecidedByMeeting,
      documentStatuses,
      meetingStatuses,
    ] = await this.prisma.$transaction([
      this.prisma.task.findMany({
        where: { ownerId, status: { in: ['TODO', 'IN_PROGRESS'] } },
        orderBy: [{ dueAt: { sort: 'asc', nulls: 'last' } }, { priority: 'desc' }, { createdAt: 'asc' }],
        take: OPEN_TASK_CAP,
        select: { id: true, title: true, status: true, priority: true, dueAt: true },
      }),
      this.prisma.task.count({ where: { ownerId, status: { in: ['TODO', 'IN_PROGRESS'] } } }),
      this.prisma.task.findMany({
        where: { ownerId, status: 'DONE', completedAt: { gte: new Date(now.getTime() - 30 * DAY) } },
        select: { completedAt: true },
      }),
      this.prisma.meeting.findMany({
        where: { ownerId, status: { not: 'AWAITING_UPLOAD' } },
        orderBy: [{ recordedAt: { sort: 'desc', nulls: 'last' } }, { uploadedAt: 'desc' }],
        take: RECENT,
        select: { id: true, title: true, status: true, recordedAt: true, uploadedAt: true },
      }),
      this.prisma.document.findMany({
        where: { ownerId, status: { not: 'AWAITING_UPLOAD' } },
        orderBy: { uploadedAt: 'desc' },
        take: RECENT,
        select: { id: true, filename: true, status: true, uploadedAt: true },
      }),
      this.prisma.actionItem.count({ where: { ownerId, status: 'PROPOSED' } }),
      this.prisma.actionItem.groupBy({
        by: ['meetingId'],
        where: { ownerId, status: 'PROPOSED' },
        _count: { _all: true },
        orderBy: { meetingId: 'asc' },
      }),
      this.prisma.document.groupBy({
        by: ['status'],
        where: { ownerId },
        _count: { _all: true },
        orderBy: { status: 'asc' },
      }),
      this.prisma.meeting.groupBy({
        by: ['status'],
        where: { ownerId },
        _count: { _all: true },
        orderBy: { status: 'asc' },
      }),
    ]);

    const undecidedFor = new Map(
      undecidedByMeeting.map((group) => [group.meetingId, (group._count as { _all: number })._all]),
    );
    const countOf = (groups: ReadonlyArray<{ status: string; _count: unknown }>, statuses: readonly string[]) =>
      groups
        .filter((group) => statuses.includes(group.status))
        .reduce((sum, group) => sum + (group._count as { _all: number })._all, 0);

    return {
      openTasks: openTasks.map(
        (task): ProjectedTask => ({
          id: task.id,
          title: task.title,
          status: task.status as ProjectedTask['status'],
          priority: task.priority,
          dueAt: task.dueAt?.toISOString() ?? null,
        }),
      ),
      openTaskCount,
      recentCompletions: completions.flatMap((task) => (task.completedAt === null ? [] : [task.completedAt.toISOString()])),
      recentMeetings: meetings.map((meeting) => ({
        id: meeting.id,
        title: meeting.title,
        status: meeting.status,
        heldAt: (meeting.recordedAt ?? meeting.uploadedAt).toISOString(),
        undecidedActionItems: undecidedFor.get(meeting.id) ?? 0,
      })),
      recentDocuments: documents.map((document) => ({
        id: document.id,
        filename: document.filename,
        status: document.status,
        uploadedAt: document.uploadedAt.toISOString(),
      })),
      undecidedActionItems: undecided,
      processing: {
        documents: countOf(documentStatuses, ['EXTRACTING', 'SUMMARISING']),
        meetings: countOf(meetingStatuses, ['TRANSCRIBING', 'SUMMARISING']),
      },
      failed: {
        documents: countOf(documentStatuses, ['FAILED_EXTRACTION', 'FAILED_SUMMARY']),
        meetings: countOf(meetingStatuses, ['FAILED_TRANSCRIPTION', 'FAILED_SUMMARY']),
      },
    };
  }
}

@Injectable()
export class PrismaDashboardStore extends DashboardStore {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  async find(ownerId: string): Promise<StoredSnapshot | null> {
    const row = await this.prisma.dashboardSnapshot.findUnique({ where: { ownerId } });
    if (row === null) return null;
    return {
      data: row.data as unknown as DashboardData,
      tasksVersion: row.tasksVersion,
      refreshedAt: row.refreshedAt,
      recommendations: (row.recommendations ?? null) as unknown as readonly Recommendation[] | null,
      recommendationsVersion: row.recommendationsVersion,
      recommendationsGeneratedAt: row.recommendationsGeneratedAt,
    };
  }

  /** Recommendations are left alone: their version says whether they still apply. */
  async save(ownerId: string, data: DashboardData, tasksVersion: string, refreshedAt: Date): Promise<void> {
    const json = data as unknown as Prisma.InputJsonValue;
    await this.prisma.dashboardSnapshot.upsert({
      where: { ownerId },
      create: { ownerId, data: json, tasksVersion, refreshedAt },
      update: { data: json, tasksVersion, refreshedAt },
    });
  }

  async saveRecommendations(
    ownerId: string,
    version: string,
    recommendations: readonly Recommendation[],
    generatedAt: Date,
  ): Promise<void> {
    await this.prisma.dashboardSnapshot.update({
      where: { ownerId },
      data: {
        recommendations: recommendations as unknown as Prisma.InputJsonValue,
        recommendationsVersion: version,
        recommendationsGeneratedAt: generatedAt,
      },
    });
  }
}
