import { beforeEach, describe, expect, it } from 'vitest';
import { FixedClock, MeetingId, UserId, type WorkspaceScope } from '../../../shared/kernel';
import { Meeting } from '../domain/meeting.entity';
import type { TranscriptSegment } from '../domain/transcript';
import {
  MeetingRepository,
  Transcriber,
  TranscriptionFailed,
  type MeetingPage,
  type TranscriptionResult,
} from './ports/meeting.ports';
import { ProcessMeetingStageUseCase } from './use-cases/meeting.use-cases';

const OWNER = UserId('44444444-4444-4444-8444-444444444444');
const OTHER = UserId('55555555-5555-4555-8555-555555555555');
const MEETING = MeetingId('11111111-1111-4111-8111-111111111111');
const NOW = new Date('2026-12-01T10:00:00.000Z');

/** Only the worker path is exercised here; the HTTP paths are covered by integration tests. */
class InMemoryMeetingRepository extends MeetingRepository {
  readonly rows = new Map<string, Meeting>();
  readonly transcripts = new Map<string, readonly TranscriptSegment[]>();
  saves = 0;

  async findForWorker(id: MeetingId, ownerId: UserId): Promise<Meeting | null> {
    const meeting = this.rows.get(id);
    // Same (id, owner) predicate as the Prisma implementation.
    return meeting !== undefined && meeting.ownerId === ownerId ? meeting : null;
  }

  async saveFromWorker(meeting: Meeting, transcript?: readonly TranscriptSegment[]): Promise<void> {
    meeting.pullEvents();
    this.saves += 1;
    this.rows.set(meeting.id, meeting);
    if (transcript !== undefined) this.transcripts.set(meeting.id, transcript);
  }

  findById(): Promise<Meeting | null> {
    throw new Error('not used');
  }
  search(): Promise<MeetingPage> {
    throw new Error('not used');
  }
  save(_scope: WorkspaceScope, _meeting: Meeting): Promise<void> {
    throw new Error('not used');
  }
  delete(): Promise<boolean> {
    throw new Error('not used');
  }
  findTranscript(): Promise<readonly TranscriptSegment[] | null> {
    throw new Error('not used');
  }
}

class FakeTranscriber extends Transcriber {
  available = true;
  outcome: TranscriptionResult | Error = {
    detectedLanguage: 'English',
    durationMs: 12_000,
    segments: [
      { startMs: 6_000, endMs: 12_000, speaker: null, text: ' and assign the follow-ups. ' },
      { startMs: 0, endMs: 6_000, speaker: null, text: 'Let us review the roadmap' },
      { startMs: 12_000, endMs: 12_500, speaker: null, text: '' },
    ],
  };
  calls = 0;

  get isAvailable(): boolean {
    return this.available;
  }

  async transcribe(): Promise<TranscriptionResult> {
    this.calls += 1;
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

describe('ProcessMeetingStageUseCase', () => {
  let meetings: InMemoryMeetingRepository;
  let transcriber: FakeTranscriber;
  let process: ProcessMeetingStageUseCase;

  const seed = (confirm = true): Meeting => {
    const meeting = Meeting.register({
      id: MEETING,
      ownerId: OWNER,
      filename: 'sync.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 1_000,
      storageKey: 'meetings/owner/sync',
      now: NOW,
    }).unwrap();
    if (confirm) meeting.confirmUploaded(NOW);
    meeting.pullEvents();
    meetings.rows.set(meeting.id, meeting);
    return meeting;
  };

  const run = (finalAttempt = false, ownerId: UserId = OWNER) =>
    process.execute({ meetingId: MEETING, ownerId, stage: 'TRANSCRIBE', finalAttempt });

  beforeEach(() => {
    meetings = new InMemoryMeetingRepository();
    transcriber = new FakeTranscriber();
    process = new ProcessMeetingStageUseCase(meetings, transcriber, new FixedClock(NOW));
  });

  it('stores a normalised transcript and marks the meeting READY', async () => {
    seed();
    expect(await run()).toBe('done');

    const meeting = meetings.rows.get(MEETING)!;
    expect(meeting.status).toBe('READY');
    expect(meeting.segmentCount).toBe(2);
    expect(meeting.detectedLanguage).toBe('English');
    expect(meetings.transcripts.get(MEETING)?.map((segment) => segment.text)).toEqual([
      'Let us review the roadmap',
      'and assign the follow-ups.',
    ]);
  });

  it('is idempotent: a redelivered job for a finished meeting does nothing', async () => {
    seed();
    await run();
    expect(await run()).toBe('skipped');
    expect(transcriber.calls).toBe(1);
  });

  it('skips a meeting whose upload was never confirmed', async () => {
    seed(false);
    expect(await run()).toBe('skipped');
    expect(transcriber.calls).toBe(0);
  });

  it('only loads the meeting for the owner named in the job', async () => {
    seed();
    expect(await run(false, OTHER)).toBe('skipped');
    expect(transcriber.calls).toBe(0);
  });

  it('leaves a transient failure TRANSCRIBING and rethrows, so the queue retry runs it', async () => {
    seed();
    transcriber.outcome = new TranscriptionFailed('Transcription is rate limited right now', true);

    await expect(run(false)).rejects.toThrow('rate limited');
    expect(meetings.rows.get(MEETING)?.status).toBe('TRANSCRIBING');
    expect(meetings.saves).toBe(0);

    // ...and the retry genuinely runs rather than skipping.
    transcriber.outcome = { detectedLanguage: null, durationMs: 1_000, segments: [] };
    expect(await run(false)).toBe('done');
  });

  it('marks the meeting failed once the last attempt is spent', async () => {
    seed();
    transcriber.outcome = new Error('socket hang up');

    expect(await run(true)).toBe('failed');
    const meeting = meetings.rows.get(MEETING)!;
    expect(meeting.status).toBe('FAILED_TRANSCRIPTION');
    // The raw error is for the logs, not the uploader.
    expect(meeting.failureReason).toBe('Transcription failed after several attempts. Try again later.');
  });

  it('fails a permanent error immediately, with its own message', async () => {
    seed();
    transcriber.outcome = new TranscriptionFailed('This file could not be read as an audio recording', false);

    expect(await run(false)).toBe('failed');
    expect(meetings.rows.get(MEETING)?.failureReason).toBe(
      'This file could not be read as an audio recording',
    );
  });

  it('fails without calling the provider when transcription is not configured', async () => {
    seed();
    transcriber.available = false;

    expect(await run()).toBe('failed');
    expect(transcriber.calls).toBe(0);
    expect(meetings.rows.get(MEETING)?.failureReason).toMatch(/not configured/);
  });
});
