import { Injectable, Logger } from '@nestjs/common';
import {
  AudioStorage,
  Clock,
  ConflictError,
  IdGenerator,
  MeetingId,
  NotFoundError,
  ValidationError,
  err,
  ok,
  type ActionItemId,
  type DomainError,
  type Result,
  type UserId,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import { CreateTaskUseCase, TASK_PRIORITIES, type TaskPriority } from '../../../tasks/tasks.module';

/** The priorities an accepted action item may be given, as the tasks module defines them. */
export { TASK_PRIORITIES };
import { normaliseProposedItems, type ActionItem } from '../../domain/action-item.entity';
import { validateAudioSize, type SupportedAudioMimeType } from '../../domain/audio-format';
import { Meeting } from '../../domain/meeting.entity';
import {
  normaliseSegments,
  validateCorrection,
  type TranscriptLine,
} from '../../domain/transcript';
import {
  ActionItemRepository,
  MeetingRepository,
  MeetingSummariser,
  SummarisationFailed,
  Transcriber,
  TranscriptionFailed,
  type MeetingPage,
  type MeetingQuery,
} from '../ports/meeting.ports';

export interface RequestMeetingUploadInput {
  readonly filename: string;
  readonly mimeType: SupportedAudioMimeType;
  readonly sizeBytes: number;
  readonly title?: string | undefined;
  readonly recordedAt?: Date | undefined;
  readonly languageHint?: string | undefined;
}

export interface MeetingUploadTicket {
  readonly meetingId: MeetingId;
  readonly uploadUrl: string;
  readonly expiresAt: Date;
}

/**
 * Upload URLs for recordings live an hour rather than fifteen minutes: a
 * 500 MB file on an ordinary office uplink takes a good part of that.
 */
const AUDIO_UPLOAD_EXPIRY_SECONDS = 60 * 60;

/**
 * Step one of the two-step upload — the same shape as documents, for the same
 * reason: the bytes go browser → storage and never through the API.
 */
@Injectable()
export class RequestMeetingUploadUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly storage: AudioStorage,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(
    scope: WorkspaceScope,
    input: RequestMeetingUploadInput,
  ): Promise<Result<MeetingUploadTicket, DomainError>> {
    const size = validateAudioSize(input.sizeBytes);
    if (size.isErr()) return err(size.unwrapErr());

    const meetingId = MeetingId(this.ids.uuid());
    // Owner in the key, client filename never — see RequestUploadUseCase.
    const storageKey = `meetings/${scope.subjectUserId}/${meetingId}`;

    const meeting = Meeting.register({
      id: meetingId,
      ownerId: scope.subjectUserId,
      title: input.title,
      recordedAt: input.recordedAt,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      storageKey,
      languageHint: input.languageHint,
      now: this.clock.now(),
    });
    if (meeting.isErr()) return err(meeting.unwrapErr());

    const presigned = await this.storage.presignUpload({
      key: storageKey,
      contentType: input.mimeType,
      contentLength: input.sizeBytes,
      expiresInSeconds: AUDIO_UPLOAD_EXPIRY_SECONDS,
    });

    await this.meetings.save(scope, meeting.unwrap());
    return ok({ meetingId, uploadUrl: presigned.url, expiresAt: presigned.expiresAt });
  }
}

/** Step two: verify the recording landed, then queue transcription. */
@Injectable()
export class ConfirmMeetingUploadUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly storage: AudioStorage,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope, id: MeetingId): Promise<Result<Meeting, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const head = await this.storage.head(meeting.storageKey);
    if (!head.exists) {
      return err(
        new ConflictError(
          'No recording has been uploaded for this meeting yet',
          'meetings.upload_missing',
        ),
      );
    }
    if (head.sizeBytes !== meeting.sizeBytes) {
      return err(
        new ValidationError(
          `Uploaded file is ${head.sizeBytes} bytes; ${meeting.sizeBytes} were declared`,
          'meetings.size_mismatch',
        ),
      );
    }

    const confirmed = meeting.confirmUploaded(this.clock.now());
    if (confirmed.isErr()) return err(confirmed.unwrapErr());

    await this.meetings.save(scope, meeting);
    return ok(meeting);
  }
}

@Injectable()
export class ListMeetingsUseCase {
  constructor(private readonly meetings: MeetingRepository) {}

  execute(scope: WorkspaceScope, query: MeetingQuery): Promise<MeetingPage> {
    return this.meetings.search(scope, query);
  }
}

@Injectable()
export class GetMeetingUseCase {
  constructor(private readonly meetings: MeetingRepository) {}

  async execute(scope: WorkspaceScope, id: MeetingId): Promise<Result<Meeting, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    return meeting === null ? err(new NotFoundError('Meeting', 'meetings.not_found')) : ok(meeting);
  }
}

@Injectable()
export class GetTranscriptUseCase {
  constructor(private readonly meetings: MeetingRepository) {}

  async execute(
    scope: WorkspaceScope,
    id: MeetingId,
  ): Promise<Result<{ meeting: Meeting; segments: readonly TranscriptLine[] }, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    if (!meeting.hasTranscript) {
      return err(
        new ConflictError(
          `This meeting has no transcript yet (status: ${meeting.status})`,
          'meetings.transcript_not_ready',
        ),
      );
    }

    const segments = await this.meetings.findTranscript(scope, id);
    return ok({ meeting, segments: segments ?? [] });
  }
}

/** A short-lived URL for playing or downloading the recording. */
@Injectable()
export class GetMeetingAudioUrlUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly storage: AudioStorage,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: MeetingId,
  ): Promise<Result<{ url: string; expiresAt: Date }, DomainError>> {
    // Scoped read first: once issued, the URL is the credential (see documents).
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    return ok(
      await this.storage.presignDownload({ key: meeting.storageKey, filename: meeting.filename }),
    );
  }
}

@Injectable()
export class UpdateMeetingUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: MeetingId,
    input: { title?: string | undefined; recordedAt?: Date | null | undefined },
  ): Promise<Result<Meeting, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const updated = meeting.update(input, this.clock.now());
    if (updated.isErr()) return err(updated.unwrapErr());

    await this.meetings.save(scope, meeting);
    return ok(meeting);
  }
}

@Injectable()
export class DeleteMeetingUseCase {
  private readonly logger = new Logger(DeleteMeetingUseCase.name);

  constructor(
    private readonly meetings: MeetingRepository,
    private readonly storage: AudioStorage,
  ) {}

  async execute(scope: WorkspaceScope, id: MeetingId): Promise<Result<void, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    await this.meetings.delete(scope, id);

    // Row first, object second, failure logged — same reasoning as documents:
    // an orphaned object is wasted bytes, a row without its file is broken UI.
    try {
      await this.storage.delete(meeting.storageKey);
    } catch (error) {
      this.logger.error(
        { err: error, storageKey: meeting.storageKey },
        'Deleted the meeting row but failed to remove the recording',
      );
    }
    return ok(undefined);
  }
}

@Injectable()
export class RetryMeetingUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope, id: MeetingId): Promise<Result<Meeting, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const retried = meeting.retry(this.clock.now());
    if (retried.isErr()) return err(retried.unwrapErr());

    // Saves the row and a fresh stage-request event — a new job.
    await this.meetings.save(scope, meeting);
    return ok(meeting);
  }
}

/**
 * Correct one line of a transcript, or revert a correction (`text: null`).
 *
 * The meeting records the edit — which re-indexes it, so search finds the
 * corrected words — and the line is stored in the same transaction. The
 * summary is deliberately NOT rewritten automatically: a correction is often
 * one misheard name, and the uploader decides whether it is worth a new
 * summary (`summaryOutdated` tells the UI to offer it).
 */
@Injectable()
export class CorrectTranscriptLineUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: MeetingId,
    position: number,
    text: string | null,
  ): Promise<Result<TranscriptLine, DomainError>> {
    let corrected: string | null = null;
    if (text !== null) {
      const valid = validateCorrection(text);
      if (valid.isErr()) return err(valid.unwrapErr());
      corrected = valid.unwrap();
    }

    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const editable = meeting.correctTranscript(this.clock.now());
    if (editable.isErr()) return err(editable.unwrapErr());

    const line = await this.meetings.saveTranscriptCorrection(scope, meeting, position, corrected);
    if (line === null) return err(new NotFoundError('Transcript line', 'meetings.transcript_line_not_found'));
    return ok(line);
  }
}

/** Re-run only the summary stage, from the current (corrected) transcript. */
@Injectable()
export class RegenerateSummaryUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope, id: MeetingId): Promise<Result<Meeting, DomainError>> {
    const meeting = await this.meetings.findById(scope, id);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const regenerated = meeting.regenerateSummary(this.clock.now());
    if (regenerated.isErr()) return err(regenerated.unwrapErr());

    // Saves SUMMARISING and a fresh MeetingSummaryRequested — a new job.
    await this.meetings.save(scope, meeting);
    return ok(meeting);
  }
}

/**
 * The worker's half of the pipeline.
 *
 * Idempotent: delivery is at-least-once, so a job for a stage the meeting is
 * no longer in is a no-op, not a second transcription or a second set of
 * action items.
 *
 * Failure handling differs from a naive "mark failed, rethrow". A meeting is
 * marked FAILED only when nothing more will happen on its own — the error is
 * permanent, or this was the queue's last attempt. Marking it failed earlier
 * would make the queue's own retry skip it (it is no longer in the stage's
 * status), so automatic retries would never actually run.
 */
@Injectable()
export class ProcessMeetingStageUseCase {
  private readonly logger = new Logger(ProcessMeetingStageUseCase.name);

  constructor(
    private readonly meetings: MeetingRepository,
    private readonly transcriber: Transcriber,
    private readonly summariser: MeetingSummariser,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    meetingId: MeetingId;
    ownerId: UserId;
    stage: 'TRANSCRIBE' | 'SUMMARISE';
    /** True when the queue will not try this job again after a failure. */
    finalAttempt: boolean;
  }): Promise<'done' | 'skipped' | 'failed'> {
    const meeting = await this.meetings.findForWorker(input.meetingId, input.ownerId);

    if (meeting === null) {
      this.logger.warn({ meetingId: input.meetingId }, 'Job for a meeting that no longer exists');
      return 'skipped';
    }

    if (input.stage === 'TRANSCRIBE') {
      if (meeting.status !== 'TRANSCRIBING') return 'skipped';
      return this.transcribe(meeting, input.finalAttempt);
    }

    if (meeting.status !== 'SUMMARISING') return 'skipped';
    return this.summarise(meeting, input.finalAttempt);
  }

  private async transcribe(meeting: Meeting, finalAttempt: boolean): Promise<'done' | 'failed'> {
    if (!this.transcriber.isAvailable) {
      // No amount of backoff conjures an API key.
      meeting.failTranscription('Transcription is not configured on this deployment', this.clock.now());
      await this.meetings.saveFromWorker(meeting);
      return 'failed';
    }

    let result;
    try {
      result = await this.transcriber.transcribe({
        storageKey: meeting.storageKey,
        mimeType: meeting.mimeType,
        languageHint: meeting.languageHint,
      });
    } catch (error) {
      const known = error instanceof TranscriptionFailed;
      const retryable = !known || error.retryable;

      if (retryable && !finalAttempt) {
        // Leave it TRANSCRIBING; the queue's next attempt picks it up.
        throw error;
      }

      meeting.failTranscription(
        known ? error.message : 'Transcription failed after several attempts. Try again later.',
        this.clock.now(),
      );
      await this.meetings.saveFromWorker(meeting);
      if (!known) {
        this.logger.error({ err: error, meetingId: meeting.id }, 'Transcription failed');
      }
      return 'failed';
    }

    const segments = normaliseSegments(result.segments);
    meeting.completeTranscription({
      detectedLanguage: result.detectedLanguage,
      durationMs: result.durationMs,
      segmentCount: segments.length,
      now: this.clock.now(),
    });
    // Also records MeetingSummaryRequested, so the next stage is queued in the
    // same transaction that stores the transcript.
    await this.meetings.saveFromWorker(meeting, { transcript: segments });
    return 'done';
  }

  private async summarise(meeting: Meeting, finalAttempt: boolean): Promise<'done' | 'failed'> {
    if (!this.summariser.isAvailable) {
      meeting.failSummary('Summarisation is not configured on this deployment', this.clock.now());
      await this.meetings.saveFromWorker(meeting);
      return 'failed';
    }

    const segments = await this.meetings.findTranscriptForWorker(meeting.id, meeting.ownerId);
    if (segments.length === 0) {
      // Silence, or nothing intelligible. Not a failure: there is simply
      // nothing to summarise, and saying so beats an invented summary.
      meeting.completeSummary({
        summary: 'No speech was detected in this recording.',
        keyPoints: [],
        now: this.clock.now(),
      });
      await this.meetings.saveFromWorker(meeting, { actionItems: [] });
      return 'done';
    }

    let result;
    try {
      result = await this.summariser.summarise({
        title: meeting.title,
        recordedAt: meeting.recordedAt,
        segments,
      });
    } catch (error) {
      const known = error instanceof SummarisationFailed;
      const retryable = !known || error.retryable;

      if (retryable && !finalAttempt) throw error;

      meeting.failSummary(
        known ? error.message : 'Summarisation failed after several attempts. Try again later.',
        this.clock.now(),
      );
      await this.meetings.saveFromWorker(meeting);
      if (!known) this.logger.error({ err: error, meetingId: meeting.id }, 'Summarisation failed');
      return 'failed';
    }

    meeting.completeSummary({
      summary: result.summary,
      keyPoints: result.keyPoints,
      now: this.clock.now(),
    });
    await this.meetings.saveFromWorker(meeting, {
      actionItems: normaliseProposedItems(result.actionItems, meeting.durationMs),
    });
    return 'done';
  }
}

@Injectable()
export class ListActionItemsUseCase {
  constructor(private readonly items: ActionItemRepository) {}

  async execute(
    scope: WorkspaceScope,
    meetingId: MeetingId,
  ): Promise<Result<readonly ActionItem[], DomainError>> {
    const items = await this.items.listForMeeting(scope, meetingId);
    if (items === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));
    return ok(items);
  }
}

/** What the uploader may change while accepting. Omitted fields use the item. */
export interface AcceptActionItemInput {
  readonly title?: string | undefined;
  readonly description?: string | null | undefined;
  readonly priority?: TaskPriority | undefined;
  readonly dueAt?: Date | null | undefined;
}

/**
 * Accept, or edit-then-accept, a proposed action item: create the task, then
 * record the link on the item.
 *
 * The task is created in the CALLER'S scope — the meeting owner's workspace —
 * and `CreateTaskUseCase` takes the owner from the scope alone. Whatever name
 * the transcript attached to the work, there is no path by which it lands in
 * anyone else's workspace (§1.3 invariant 2).
 *
 * Two writes in two modules cannot share a transaction here without one module
 * reaching into the other's persistence, so the pair is made safe to repeat
 * instead: creating a task from an item is idempotent (a second attempt gets
 * the first task back), and a unique index settles a true double submit.
 */
@Injectable()
export class AcceptActionItemUseCase {
  constructor(
    private readonly meetings: MeetingRepository,
    private readonly items: ActionItemRepository,
    private readonly createTask: CreateTaskUseCase,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    meetingId: MeetingId,
    itemId: ActionItemId,
    input: AcceptActionItemInput = {},
  ): Promise<Result<ActionItem, DomainError>> {
    const meeting = await this.meetings.findById(scope, meetingId);
    if (meeting === null) return err(new NotFoundError('Meeting', 'meetings.not_found'));

    const item = await this.items.findById(scope, meetingId, itemId);
    if (item === null) return err(new NotFoundError('Action item', 'meetings.action_item_not_found'));

    const acceptable = item.ensureAcceptable();
    if (acceptable.isErr()) return err(acceptable.unwrapErr());

    const task = await this.createTask.execute(scope, {
      title: input.title ?? taskTitleFrom(item.description),
      description:
        input.description === undefined ? taskDescriptionFrom(item, meeting) : input.description,
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      dueAt: input.dueAt ?? null,
      createdFromActionItemId: item.id,
    });
    if (task.isErr()) return err(task.unwrapErr());

    const accepted = item.accept(task.unwrap().id, this.clock.now());
    if (accepted.isErr()) return err(accepted.unwrapErr());

    await this.items.save(scope, item);
    return ok(item);
  }
}

@Injectable()
export class DiscardActionItemUseCase {
  constructor(
    private readonly items: ActionItemRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    meetingId: MeetingId,
    itemId: ActionItemId,
  ): Promise<Result<ActionItem, DomainError>> {
    const item = await this.items.findById(scope, meetingId, itemId);
    if (item === null) return err(new NotFoundError('Action item', 'meetings.action_item_not_found'));

    const discarded = item.discard(this.clock.now());
    if (discarded.isErr()) return err(discarded.unwrapErr());

    await this.items.save(scope, item);
    return ok(item);
  }
}

/** Task titles cap at 200; an action item can be a long sentence. */
const taskTitleFrom = (description: string): string =>
  description.length <= 200 ? description : `${description.slice(0, 197).trimEnd()}...`;

/**
 * Carries the context a bare title loses: where the work came from, and the
 * name and deadline that were said aloud — as text, never as an owner or a
 * parsed date.
 */
const taskDescriptionFrom = (item: ActionItem, meeting: Meeting): string => {
  const lines = [`From the meeting "${meeting.title}".`];
  if (item.description.length > 200) lines.push('', item.description);
  if (item.assigneeName !== null) lines.push(`Mentioned for: ${item.assigneeName}`);
  if (item.dueHint !== null) lines.push(`Due (as said): ${item.dueHint}`);
  return lines.join('\n');
};
