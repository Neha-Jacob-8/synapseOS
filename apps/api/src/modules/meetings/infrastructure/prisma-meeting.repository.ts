import { Injectable } from '@nestjs/common';
import { Prisma, type Meeting as MeetingRow } from '@prisma/client';
import { MeetingId, UserId, type WorkspaceScope } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { RequestContextService } from '../../../shared/request-context/request-context.module';
import type { ProposedActionItem } from '../domain/action-item.entity';
import { Meeting } from '../domain/meeting.entity';
import type { TranscriptLine, TranscriptSegment } from '../domain/transcript';
import {
  MeetingRepository,
  type MeetingPage,
  type MeetingQuery,
} from '../application/ports/meeting.ports';

const toMeeting = (row: MeetingRow): Meeting =>
  Meeting.fromSnapshot({
    id: MeetingId(row.id),
    ownerId: UserId(row.ownerId),
    title: row.title,
    recordedAt: row.recordedAt,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    storageKey: row.storageKey,
    languageHint: row.languageHint,
    status: row.status,
    failureReason: row.failureReason,
    detectedLanguage: row.detectedLanguage,
    durationMs: row.durationMs,
    segmentCount: row.segmentCount,
    summary: row.summary,
    keyPoints: toStringArray(row.keyPoints),
    uploadedAt: row.uploadedAt,
    transcribedAt: row.transcribedAt,
    summarisedAt: row.summarisedAt,
    transcriptEditedAt: row.transcriptEditedAt,
  });

const LINE_SELECT = {
  position: true,
  startMs: true,
  endMs: true,
  speaker: true,
  text: true,
  originalText: true,
  editedAt: true,
} as const;

const toStringArray = (value: Prisma.JsonValue | null): string[] | null =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : null;

/**
 * Segments are inserted in batches. A two-hour meeting is well over a thousand
 * rows, and one INSERT with tens of thousands of bound parameters runs into
 * Postgres's 65,535-parameter ceiling sooner than it looks.
 */
const SEGMENT_BATCH = 500;

@Injectable()
export class PrismaMeetingRepository extends MeetingRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContextService,
  ) {
    super();
  }

  async findById(scope: WorkspaceScope, id: MeetingId): Promise<Meeting | null> {
    const row = await this.prisma.meeting.findFirst({
      where: { id, ownerId: scope.subjectUserId },
    });
    return row === null ? null : toMeeting(row);
  }

  async search(scope: WorkspaceScope, query: MeetingQuery): Promise<MeetingPage> {
    const where: Prisma.MeetingWhereInput = {
      ownerId: scope.subjectUserId,
      ...(query.status === undefined ? {} : { status: { in: [...query.status] } }),
      ...(query.search === undefined || query.search.trim() === ''
        ? {}
        : { title: { contains: query.search, mode: 'insensitive' } }),
    };

    const [items, total] = await this.prisma.$transaction([
      this.prisma.meeting.findMany({
        where,
        // Most recent meeting first; fall back to upload time when the
        // uploader did not say when it happened.
        orderBy: [{ recordedAt: { sort: 'desc', nulls: 'last' } }, { uploadedAt: 'desc' }],
        take: query.limit,
        skip: query.offset,
      }),
      this.prisma.meeting.count({ where }),
    ]);

    return { items: items.map(toMeeting), total };
  }

  async findTranscript(scope: WorkspaceScope, id: MeetingId): Promise<readonly TranscriptLine[] | null> {
    // The owner predicate is on the segments themselves (§1.3 invariant 4),
    // not inferred from a meeting lookup done elsewhere.
    return this.prisma.transcriptSegment.findMany({
      where: { meetingId: id, ownerId: scope.subjectUserId },
      orderBy: { position: 'asc' },
      select: LINE_SELECT,
    });
  }

  async saveTranscriptCorrection(
    scope: WorkspaceScope,
    meeting: Meeting,
    position: number,
    text: string | null,
  ): Promise<TranscriptLine | null> {
    const events = meeting.pullEvents();
    return this.prisma.$transaction(async (tx) => {
      const line = await tx.transcriptSegment.findFirst({
        where: { meetingId: meeting.id, ownerId: scope.subjectUserId, position },
        select: { id: true, text: true, originalText: true },
      });
      if (line === null) return null;

      const updated = await tx.transcriptSegment.update({
        where: { id: line.id },
        data:
          text === null
            ? // Revert: back to what transcription produced, if it was ever changed.
              { text: line.originalText ?? line.text, originalText: null, editedAt: null }
            : {
                text,
                // Kept on the FIRST correction only, so revert always reaches the machine text.
                originalText: line.originalText ?? line.text,
                editedAt: meeting.transcriptEditedAt,
              },
        select: LINE_SELECT,
      });
      await this.writeAggregate(tx, meeting, scope.subjectUserId, events);
      return updated;
    });
  }

  save(scope: WorkspaceScope, meeting: Meeting): Promise<void> {
    return this.persist(meeting, scope.subjectUserId);
  }

  async findTranscriptForWorker(
    id: MeetingId,
    ownerId: UserId,
  ): Promise<readonly TranscriptSegment[]> {
    return this.prisma.transcriptSegment.findMany({
      where: { meetingId: id, ownerId },
      orderBy: { position: 'asc' },
      select: { startMs: true, endMs: true, speaker: true, text: true },
    });
  }

  saveFromWorker(
    meeting: Meeting,
    output: {
      readonly transcript?: readonly TranscriptSegment[];
      readonly actionItems?: readonly ProposedActionItem[];
    } = {},
  ): Promise<void> {
    return this.persist(meeting, meeting.ownerId, output.transcript, output.actionItems);
  }

  private async persist(
    meeting: Meeting,
    ownerId: string,
    transcript?: readonly TranscriptSegment[],
    actionItems?: readonly ProposedActionItem[],
  ): Promise<void> {
    const events = meeting.pullEvents();

    await this.prisma.$transaction(
      async (tx) => {
        await this.writeAggregate(tx, meeting, ownerId, events);

        if (transcript !== undefined) {
          // Replace, never append: a redelivered job must not double the
          // transcript.
          await tx.transcriptSegment.deleteMany({ where: { meetingId: meeting.id } });
          for (let start = 0; start < transcript.length; start += SEGMENT_BATCH) {
            await tx.transcriptSegment.createMany({
              data: transcript.slice(start, start + SEGMENT_BATCH).map((segment, offset) => ({
                meetingId: meeting.id,
                ownerId,
                position: start + offset,
                startMs: segment.startMs,
                endMs: segment.endMs,
                speaker: segment.speaker,
                text: segment.text,
              })),
            });
          }
        }

        if (actionItems !== undefined) {
          // Replace, never append, for the same reason — but only what is
          // still UNDECIDED. A regenerated summary (after transcript
          // corrections) must not undo what the uploader already accepted or
          // discarded, nor orphan the tasks made from it. New proposals that
          // repeat a decided item are dropped, and numbering continues after
          // the kept items so positions never collide.
          const decided = await tx.actionItem.findMany({
            where: { meetingId: meeting.id, status: { not: 'PROPOSED' } },
            select: { position: true, description: true },
          });
          await tx.actionItem.deleteMany({ where: { meetingId: meeting.id, status: 'PROPOSED' } });
          const known = new Set(decided.map((item) => item.description.trim().toLowerCase()));
          const fresh = actionItems.filter((item) => !known.has(item.description.trim().toLowerCase()));
          const firstPosition = decided.length === 0 ? 0 : Math.max(...decided.map((item) => item.position)) + 1;
          if (fresh.length > 0) {
            await tx.actionItem.createMany({
              data: fresh.map((item, offset) => ({
                position: firstPosition + offset,
                meetingId: meeting.id,
                ownerId,
                description: item.description,
                assigneeName: item.assigneeName,
                dueHint: item.dueHint,
                sourceStartMs: item.sourceStartMs,
              })),
            });
          }
        }
      },
      // Writing a long transcript can outlast Prisma's 5-second default.
      { timeout: 30_000 },
    );
  }

  /** The meeting row and its recorded events, inside the caller's transaction. */
  private async writeAggregate(
    tx: Prisma.TransactionClient,
    meeting: Meeting,
    ownerId: string,
    events: ReturnType<Meeting['pullEvents']>,
  ): Promise<void> {
    const data = {
      title: meeting.title,
      recordedAt: meeting.recordedAt,
      status: meeting.status,
      failureReason: meeting.failureReason,
      detectedLanguage: meeting.detectedLanguage,
      durationMs: meeting.durationMs,
      segmentCount: meeting.segmentCount,
      transcribedAt: meeting.transcribedAt,
      summary: meeting.summary,
      keyPoints: meeting.keyPoints === null ? Prisma.DbNull : meeting.keyPoints,
      summarisedAt: meeting.summarisedAt,
      transcriptEditedAt: meeting.transcriptEditedAt,
    };

    await tx.meeting.upsert({
      where: { id: meeting.id },
      create: {
        id: meeting.id,
        ownerId,
        filename: meeting.filename,
        mimeType: meeting.mimeType,
        sizeBytes: meeting.sizeBytes,
        storageKey: meeting.storageKey,
        languageHint: meeting.languageHint,
        uploadedAt: meeting.uploadedAt,
        ...data,
      },
      update: data,
    });

    if (events.length > 0) {
      await tx.outboxEvent.createMany({
        data: events.map((event) => ({
          eventName: event.eventName,
          aggregateType: 'Meeting',
          aggregateId: meeting.id,
          payload: JSON.parse(JSON.stringify(event)) as Prisma.InputJsonValue,
          correlationId: this.context.correlationId ?? null,
          occurredAt: event.occurredAt,
        })),
      });
    }
  }

  /** Row, segments (by cascade) and a search-removal event, in one transaction. */
  async delete(scope: WorkspaceScope, id: MeetingId): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.meeting.deleteMany({
        where: { id, ownerId: scope.subjectUserId },
      });
      if (count === 0) return false;

      await tx.outboxEvent.create({
        data: {
          eventName: 'meetings.deleted',
          aggregateType: 'Meeting',
          aggregateId: id,
          payload: { meetingId: id, ownerId: scope.subjectUserId },
          correlationId: this.context.correlationId ?? null,
        },
      });
      return true;
    });
  }

  async findForWorker(id: MeetingId, ownerId: UserId): Promise<Meeting | null> {
    const row = await this.prisma.meeting.findFirst({ where: { id, ownerId } });
    return row === null ? null : toMeeting(row);
  }
}
