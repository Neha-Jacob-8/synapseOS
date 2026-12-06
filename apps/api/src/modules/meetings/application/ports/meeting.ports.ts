import {
  type ActionItemId,
  type MeetingId,
  type UserId,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import type { ActionItem, ProposedActionItem } from '../../domain/action-item.entity';
import type { Meeting, MeetingStatus } from '../../domain/meeting.entity';
import type { TranscriptLine, TranscriptSegment } from '../../domain/transcript';

export interface MeetingQuery {
  readonly status?: readonly MeetingStatus[];
  /** Matches the title. Transcript text is searched through `/search`. */
  readonly search?: string;
  readonly limit: number;
  readonly offset: number;
}

export interface MeetingPage {
  readonly items: readonly Meeting[];
  readonly total: number;
}

/**
 * Persistence port — scope-first, like every repository (§3.1).
 *
 * The transcript is written and read through this port too, but separately
 * from the aggregate: thousands of segments have no business being loaded to
 * rename a meeting.
 */
export abstract class MeetingRepository {
  abstract findById(scope: WorkspaceScope, id: MeetingId): Promise<Meeting | null>;
  abstract search(scope: WorkspaceScope, query: MeetingQuery): Promise<MeetingPage>;
  abstract save(scope: WorkspaceScope, meeting: Meeting): Promise<void>;
  abstract delete(scope: WorkspaceScope, id: MeetingId): Promise<boolean>;

  /** Ordered lines, with their correction state. */
  abstract findTranscript(scope: WorkspaceScope, id: MeetingId): Promise<readonly TranscriptLine[] | null>;

  /**
   * Store a manual correction to one line — or, with `text: null`, restore
   * what transcription produced — in the same transaction as the meeting row
   * and its re-index event. The original text is kept on the first edit only,
   * so revert always returns to the machine transcript. Null when the meeting
   * has no line at that position in this scope.
   */
  abstract saveTranscriptCorrection(
    scope: WorkspaceScope,
    meeting: Meeting,
    position: number,
    text: string | null,
  ): Promise<TranscriptLine | null>;

  /** The worker's read path — (id, owner) from the job payload. See DocumentRepository. */
  abstract findForWorker(id: MeetingId, ownerId: UserId): Promise<Meeting | null>;

  /** Same (id, owner) predicate, for the summary stage. */
  abstract findTranscriptForWorker(
    id: MeetingId,
    ownerId: UserId,
  ): Promise<readonly TranscriptSegment[]>;

  /**
   * The worker's write path. A stage's output REPLACES any earlier output, in
   * the same transaction as the meeting row — so a redelivered job cannot
   * leave a transcript with every segment twice, or two copies of every
   * action item.
   */
  abstract saveFromWorker(
    meeting: Meeting,
    output?: {
      readonly transcript?: readonly TranscriptSegment[];
      readonly actionItems?: readonly ProposedActionItem[];
    },
  ): Promise<void>;
}

/**
 * Action items, scoped like everything else and always addressed through
 * their meeting — an item id alone is never enough to reach one.
 */
export abstract class ActionItemRepository {
  /** Ordered items, or null when no such meeting exists in this scope. */
  abstract listForMeeting(
    scope: WorkspaceScope,
    meetingId: MeetingId,
  ): Promise<readonly ActionItem[] | null>;

  abstract findById(
    scope: WorkspaceScope,
    meetingId: MeetingId,
    id: ActionItemId,
  ): Promise<ActionItem | null>;

  abstract save(scope: WorkspaceScope, item: ActionItem): Promise<void>;
}

export interface TranscriptionResult {
  /** As the provider reports it (e.g. "English"); null when it does not say. */
  readonly detectedLanguage: string | null;
  readonly durationMs: number;
  readonly segments: readonly TranscriptSegment[];
}

/**
 * Speech to text.
 *
 * Takes the storage key rather than bytes: a recording can be hundreds of
 * megabytes, and how it gets from storage to the model — streamed to disk,
 * transcoded, chunked — is the adapter's business. The use case only decides
 * what to do with the result or the failure.
 */
export abstract class Transcriber {
  abstract get isAvailable(): boolean;
  abstract transcribe(input: {
    storageKey: string;
    mimeType: string;
    languageHint: string | null;
  }): Promise<TranscriptionResult>;
}

export class TranscriptionFailed extends Error {
  constructor(
    /** Shown to the uploader, so it says what to do rather than what broke. */
    message: string,
    /**
     * False when another attempt cannot help: a file that is not audio, a
     * recording over the length limit, a rejected API key. Retrying those just
     * delays telling the uploader.
     */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'TranscriptionFailed';
  }
}

export interface MeetingSummary {
  readonly summary: string;
  readonly keyPoints: string[];
  readonly actionItems: readonly ProposedActionItem[];
}

/**
 * Transcript to summary, key points and proposed action items (6b).
 *
 * The transcript is untrusted text — anyone can say anything in a meeting —
 * and nothing this returns takes effect on its own: action items are
 * proposals until the uploader accepts them, and acceptance always creates
 * the task in the uploader's own workspace.
 */
export abstract class MeetingSummariser {
  abstract get isAvailable(): boolean;
  abstract summarise(input: {
    title: string;
    recordedAt: Date | null;
    segments: readonly TranscriptSegment[];
  }): Promise<MeetingSummary>;
}

export class SummarisationFailed extends Error {
  constructor(
    message: string,
    /** False for a rejected key or a request the API refuses outright. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'SummarisationFailed';
  }
}
