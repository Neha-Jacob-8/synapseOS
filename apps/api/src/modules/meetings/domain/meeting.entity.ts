import {
  AggregateRoot,
  ConflictError,
  DomainEvent,
  ValidationError,
  err,
  ok,
  type MeetingId,
  type Result,
  type UserId,
} from '../../../shared/kernel';
import { validateAudioSize, type SupportedAudioMimeType } from './audio-format';

export const MEETING_STATUSES = [
  'AWAITING_UPLOAD',
  'TRANSCRIBING',
  'READY',
  'FAILED_TRANSCRIPTION',
] as const;

export type MeetingStatus = (typeof MEETING_STATUSES)[number];

export const MAX_TITLE_LENGTH = 200;

/**
 * Transcription should run (again).
 *
 * Emitted on confirm AND on retry. Each emission is its own outbox row, so each
 * becomes its own job — which is what makes a manual retry actually re-run the
 * stage rather than flip a status and wait for a job that will never come.
 */
export class MeetingTranscriptionRequested extends DomainEvent {
  readonly eventName = 'meetings.transcription_requested';

  constructor(
    readonly meetingId: MeetingId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

/** The meeting has a transcript, or a new title, worth (re)indexing. */
export class MeetingIndexable extends DomainEvent {
  readonly eventName = 'meetings.indexable';

  constructor(
    readonly meetingId: MeetingId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

export interface MeetingSnapshot {
  readonly id: MeetingId;
  readonly ownerId: UserId;
  readonly title: string;
  readonly recordedAt: Date | null;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly storageKey: string;
  readonly languageHint: string | null;
  readonly status: MeetingStatus;
  readonly failureReason: string | null;
  readonly detectedLanguage: string | null;
  readonly durationMs: number | null;
  readonly segmentCount: number | null;
  readonly uploadedAt: Date;
  readonly transcribedAt: Date | null;
}

/**
 * A recorded meeting and everything derived from it.
 *
 * Mirrors `Document`: the status is the pipeline STAGE, each stage persists its
 * output before the next begins (§3.2), and `AWAITING_UPLOAD` covers the window
 * where the row exists but the presigned upload has not landed.
 *
 * The owner is the UPLOADER, and that is load-bearing beyond scoping: Phase 6b
 * turns action items into tasks owned by this user and nobody else, whatever
 * names the transcript mentions (§1.3 invariant 2).
 *
 * The transcript itself is not held here. It can run to thousands of segments,
 * and almost nothing that loads a meeting needs them — so they are persisted
 * alongside the aggregate by the repository and read through their own query.
 */
export class Meeting extends AggregateRoot {
  private constructor(
    readonly id: MeetingId,
    readonly ownerId: UserId,
    private _title: string,
    private _recordedAt: Date | null,
    readonly filename: string,
    readonly mimeType: string,
    readonly sizeBytes: number,
    readonly storageKey: string,
    readonly languageHint: string | null,
    private _status: MeetingStatus,
    private _failureReason: string | null,
    private _detectedLanguage: string | null,
    private _durationMs: number | null,
    private _segmentCount: number | null,
    readonly uploadedAt: Date,
    private _transcribedAt: Date | null,
  ) {
    super();
  }

  get title(): string {
    return this._title;
  }
  get recordedAt(): Date | null {
    return this._recordedAt;
  }
  get status(): MeetingStatus {
    return this._status;
  }
  get failureReason(): string | null {
    return this._failureReason;
  }
  get detectedLanguage(): string | null {
    return this._detectedLanguage;
  }
  get durationMs(): number | null {
    return this._durationMs;
  }
  get segmentCount(): number | null {
    return this._segmentCount;
  }
  get transcribedAt(): Date | null {
    return this._transcribedAt;
  }

  get isProcessing(): boolean {
    return this._status === 'TRANSCRIBING';
  }

  get hasTranscript(): boolean {
    return this._status === 'READY';
  }

  static register(input: {
    id: MeetingId;
    ownerId: UserId;
    title?: string | undefined;
    recordedAt?: Date | null | undefined;
    filename: string;
    mimeType: SupportedAudioMimeType;
    sizeBytes: number;
    storageKey: string;
    languageHint?: string | null | undefined;
    now: Date;
  }): Result<Meeting, ValidationError> {
    const filename = input.filename.trim();
    if (filename.length === 0) {
      return err(new ValidationError('Filename is required', 'meetings.filename_required'));
    }
    if (filename.length > 400) {
      return err(new ValidationError('Filename is too long', 'meetings.filename_too_long'));
    }

    // No title given: the filename without its extension is a better default
    // than nothing, and the uploader can rename it later.
    const title = validateTitle(input.title ?? titleFromFilename(filename));
    if (title.isErr()) return err(title.unwrapErr());

    const size = validateAudioSize(input.sizeBytes);
    if (size.isErr()) return err(size.unwrapErr());

    return ok(
      new Meeting(
        input.id,
        input.ownerId,
        title.unwrap(),
        input.recordedAt ?? null,
        filename,
        input.mimeType,
        input.sizeBytes,
        input.storageKey,
        input.languageHint ?? null,
        'AWAITING_UPLOAD',
        null,
        null,
        null,
        null,
        input.now,
        null,
      ),
    );
  }

  static fromSnapshot(snapshot: MeetingSnapshot): Meeting {
    return new Meeting(
      snapshot.id,
      snapshot.ownerId,
      snapshot.title,
      snapshot.recordedAt,
      snapshot.filename,
      snapshot.mimeType,
      snapshot.sizeBytes,
      snapshot.storageKey,
      snapshot.languageHint,
      snapshot.status,
      snapshot.failureReason,
      snapshot.detectedLanguage,
      snapshot.durationMs,
      snapshot.segmentCount,
      snapshot.uploadedAt,
      snapshot.transcribedAt,
    );
  }

  /** The caller has verified with storage that the recording exists. */
  confirmUploaded(now: Date): Result<void, ConflictError> {
    if (this._status !== 'AWAITING_UPLOAD') {
      return err(
        new ConflictError(
          `Upload was already confirmed (status: ${this._status})`,
          'meetings.already_uploaded',
        ),
      );
    }

    this._status = 'TRANSCRIBING';
    this.recordEvent(new MeetingTranscriptionRequested(this.id, this.ownerId, now));
    return ok(undefined);
  }

  completeTranscription(input: {
    detectedLanguage: string | null;
    durationMs: number;
    segmentCount: number;
    now: Date;
  }): void {
    this._detectedLanguage = input.detectedLanguage;
    this._durationMs = Math.max(0, Math.round(input.durationMs));
    this._segmentCount = input.segmentCount;
    this._failureReason = null;
    this._status = 'READY';
    this._transcribedAt = input.now;
    this.recordEvent(new MeetingIndexable(this.id, this.ownerId, input.now));
  }

  /**
   * Record a failure the uploader has to see.
   *
   * Called only once retrying has stopped being worthwhile — a file ffmpeg
   * cannot decode, or the last attempt after transient errors. A meeting that
   * shows FAILED while the queue is still quietly retrying it would invite a
   * manual retry that races the automatic one.
   */
  failTranscription(reason: string): void {
    this._status = 'FAILED_TRANSCRIPTION';
    this._failureReason = reason.slice(0, 2_000);
  }

  /** Re-run transcription after a failure. Queues a fresh job. */
  retry(now: Date): Result<void, ConflictError> {
    if (this._status !== 'FAILED_TRANSCRIPTION') {
      return err(
        new ConflictError(
          `Only a failed meeting can be retried (status: ${this._status})`,
          'meetings.not_retryable',
        ),
      );
    }

    this._status = 'TRANSCRIBING';
    this._failureReason = null;
    this.recordEvent(new MeetingTranscriptionRequested(this.id, this.ownerId, now));
    return ok(undefined);
  }

  update(
    input: { title?: string | undefined; recordedAt?: Date | null | undefined },
    now: Date,
  ): Result<void, ValidationError> {
    let changed = false;

    if (input.title !== undefined) {
      const title = validateTitle(input.title);
      if (title.isErr()) return err(title.unwrapErr());
      changed = title.unwrap() !== this._title;
      this._title = title.unwrap();
    }

    if (input.recordedAt !== undefined) {
      this._recordedAt = input.recordedAt;
    }

    // The title is part of the search entry; re-index only when there is a
    // transcript for the entry to hold. Before that, the meeting is not indexed.
    if (changed && this.hasTranscript) {
      this.recordEvent(new MeetingIndexable(this.id, this.ownerId, now));
    }
    return ok(undefined);
  }
}

const validateTitle = (raw: string): Result<string, ValidationError> => {
  const title = raw.trim();
  if (title.length === 0) {
    return err(new ValidationError('Title is required', 'meetings.title_required'));
  }
  if (title.length > MAX_TITLE_LENGTH) {
    return err(
      new ValidationError(
        `Title must be at most ${MAX_TITLE_LENGTH} characters`,
        'meetings.title_too_long',
      ),
    );
  }
  return ok(title);
};

const titleFromFilename = (filename: string): string => {
  const withoutExtension = filename.replace(/\.[^.]+$/, '').trim();
  return (withoutExtension === '' ? filename : withoutExtension).slice(0, MAX_TITLE_LENGTH);
};
