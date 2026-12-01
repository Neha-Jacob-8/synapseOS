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
  type DomainError,
  type Result,
  type UserId,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import { validateAudioSize, type SupportedAudioMimeType } from '../../domain/audio-format';
import { Meeting } from '../../domain/meeting.entity';
import { normaliseSegments, type TranscriptSegment } from '../../domain/transcript';
import {
  MeetingRepository,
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
  ): Promise<Result<{ meeting: Meeting; segments: readonly TranscriptSegment[] }, DomainError>> {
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

    // Saves the row and a fresh MeetingTranscriptionRequested — a new job.
    await this.meetings.save(scope, meeting);
    return ok(meeting);
  }
}

/**
 * The worker's half of the pipeline.
 *
 * Idempotent: delivery is at-least-once, so a TRANSCRIBE job for a meeting
 * that is no longer TRANSCRIBING is a no-op, not a second transcription.
 *
 * Failure handling differs from a naive "mark failed, rethrow". A meeting is
 * marked FAILED only when nothing more will happen on its own — the error is
 * permanent, or this was the queue's last attempt. Marking it failed earlier
 * would make the queue's own retry skip it (it is no longer TRANSCRIBING), so
 * automatic retries would never actually run.
 */
@Injectable()
export class ProcessMeetingStageUseCase {
  private readonly logger = new Logger(ProcessMeetingStageUseCase.name);

  constructor(
    private readonly meetings: MeetingRepository,
    private readonly transcriber: Transcriber,
    private readonly clock: Clock,
  ) {}

  async execute(input: {
    meetingId: MeetingId;
    ownerId: UserId;
    stage: 'TRANSCRIBE';
    /** True when the queue will not try this job again after a failure. */
    finalAttempt: boolean;
  }): Promise<'done' | 'skipped' | 'failed'> {
    const meeting = await this.meetings.findForWorker(input.meetingId, input.ownerId);

    if (meeting === null) {
      this.logger.warn({ meetingId: input.meetingId }, 'Job for a meeting that no longer exists');
      return 'skipped';
    }
    if (meeting.status !== 'TRANSCRIBING') return 'skipped';

    if (!this.transcriber.isAvailable) {
      // No amount of backoff conjures an API key.
      meeting.failTranscription('Transcription is not configured on this deployment');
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

      if (retryable && !input.finalAttempt) {
        // Leave it TRANSCRIBING; the queue's next attempt picks it up.
        throw error;
      }

      meeting.failTranscription(
        known ? error.message : 'Transcription failed after several attempts. Try again later.',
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
    await this.meetings.saveFromWorker(meeting, segments);
    return 'done';
  }
}
