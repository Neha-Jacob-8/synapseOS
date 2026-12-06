import { beforeEach, describe, expect, it } from 'vitest';
import {
  FixedClock,
  MeetingId,
  UserId,
  type DomainEvent,
  type WorkspaceScope,
} from '../../../shared/kernel';
import type { ProposedActionItem } from '../domain/action-item.entity';
import { Meeting } from '../domain/meeting.entity';
import type { TranscriptLine, TranscriptSegment } from '../domain/transcript';
import {
  MeetingRepository,
  MeetingSummariser,
  SummarisationFailed,
  Transcriber,
  TranscriptionFailed,
  type MeetingPage,
  type MeetingSummary,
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
  readonly actionItems = new Map<string, readonly ProposedActionItem[]>();
  readonly events: DomainEvent[] = [];
  saves = 0;

  async findForWorker(id: MeetingId, ownerId: UserId): Promise<Meeting | null> {
    const meeting = this.rows.get(id);
    // Same (id, owner) predicate as the Prisma implementation.
    return meeting !== undefined && meeting.ownerId === ownerId ? meeting : null;
  }

  async findTranscriptForWorker(id: MeetingId, ownerId: UserId): Promise<readonly TranscriptSegment[]> {
    return this.rows.get(id)?.ownerId === ownerId ? (this.transcripts.get(id) ?? []) : [];
  }

  async saveFromWorker(
    meeting: Meeting,
    output: {
      transcript?: readonly TranscriptSegment[];
      actionItems?: readonly ProposedActionItem[];
    } = {},
  ): Promise<void> {
    this.events.push(...meeting.pullEvents());
    this.saves += 1;
    this.rows.set(meeting.id, meeting);
    if (output.transcript !== undefined) this.transcripts.set(meeting.id, output.transcript);
    if (output.actionItems !== undefined) this.actionItems.set(meeting.id, output.actionItems);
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
  findTranscript(): Promise<readonly TranscriptLine[] | null> {
    throw new Error('not used');
  }
  saveTranscriptCorrection(): Promise<TranscriptLine | null> {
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

class FakeSummariser extends MeetingSummariser {
  available = true;
  outcome: MeetingSummary | Error = {
    summary: 'The team reviewed the roadmap.',
    keyPoints: ['Roadmap reviewed'],
    actionItems: [
      { description: 'Draft the rollback runbook', assigneeName: 'Sam', dueHint: 'by Friday', sourceStartMs: 6_000 },
      { description: ' Draft the   rollback runbook ', assigneeName: null, dueHint: null, sourceStartMs: null },
      { description: 'Book the review', assigneeName: null, dueHint: null, sourceStartMs: 999_999_999 },
    ],
  };
  calls = 0;

  get isAvailable(): boolean {
    return this.available;
  }

  async summarise(): Promise<MeetingSummary> {
    this.calls += 1;
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

describe('ProcessMeetingStageUseCase', () => {
  let meetings: InMemoryMeetingRepository;
  let transcriber: FakeTranscriber;
  let summariser: FakeSummariser;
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
    summariser = new FakeSummariser();
    process = new ProcessMeetingStageUseCase(meetings, transcriber, summariser, new FixedClock(NOW));
  });

  it('stores a normalised transcript and queues the summary stage', async () => {
    seed();
    expect(await run()).toBe('done');

    const meeting = meetings.rows.get(MEETING)!;
    expect(meeting.status).toBe('SUMMARISING');
    expect(meeting.hasTranscript).toBe(true);
    expect(meetings.events.map((event) => event.eventName)).toEqual([
      'meetings.indexable',
      'meetings.summary_requested',
    ]);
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

describe('ProcessMeetingStageUseCase — summary stage', () => {
  let meetings: InMemoryMeetingRepository;
  let summariser: FakeSummariser;
  let process: ProcessMeetingStageUseCase;

  const transcribed = (): Meeting => {
    const meeting = Meeting.register({
      id: MEETING,
      ownerId: OWNER,
      filename: 'sync.mp3',
      mimeType: 'audio/mpeg',
      sizeBytes: 1_000,
      storageKey: 'meetings/owner/sync',
      now: NOW,
    }).unwrap();
    meeting.confirmUploaded(NOW);
    meeting.completeTranscription({ detectedLanguage: 'English', durationMs: 12_000, segmentCount: 1, now: NOW });
    meeting.pullEvents();
    meetings.rows.set(meeting.id, meeting);
    meetings.transcripts.set(meeting.id, [
      { startMs: 0, endMs: 6_000, speaker: null, text: 'Sam will draft the rollback runbook by Friday.' },
    ]);
    return meeting;
  };

  const summarise = (finalAttempt = false) =>
    process.execute({ meetingId: MEETING, ownerId: OWNER, stage: 'SUMMARISE', finalAttempt });

  beforeEach(() => {
    meetings = new InMemoryMeetingRepository();
    summariser = new FakeSummariser();
    process = new ProcessMeetingStageUseCase(
      meetings,
      new FakeTranscriber(),
      summariser,
      new FixedClock(NOW),
    );
  });

  it('stores the summary and cleaned-up action items, then marks the meeting READY', async () => {
    transcribed();
    expect(await summarise()).toBe('done');

    const meeting = meetings.rows.get(MEETING)!;
    expect(meeting).toMatchObject({
      status: 'READY',
      summary: 'The team reviewed the roadmap.',
      keyPoints: ['Roadmap reviewed'],
      summarisedAt: NOW,
    });
    // The duplicate is dropped, and a timestamp past the end of the recording
    // is not trusted.
    expect(meetings.actionItems.get(MEETING)).toEqual([
      { description: 'Draft the rollback runbook', assigneeName: 'Sam', dueHint: 'by Friday', sourceStartMs: 6_000 },
      { description: 'Book the review', assigneeName: null, dueHint: null, sourceStartMs: null },
    ]);
    expect(meetings.events.map((event) => event.eventName)).toEqual(['meetings.indexable']);
  });

  it('is idempotent: a redelivered summary job for a READY meeting does nothing', async () => {
    transcribed();
    await summarise();
    expect(await summarise()).toBe('skipped');
    expect(summariser.calls).toBe(1);
  });

  it('keeps the meeting SUMMARISING on a retryable error while attempts remain', async () => {
    transcribed();
    summariser.outcome = new SummarisationFailed('Summarisation is rate limited right now', true);

    await expect(summarise()).rejects.toThrow('rate limited');
    expect(meetings.rows.get(MEETING)?.status).toBe('SUMMARISING');

    expect(await summarise(true)).toBe('failed');
    expect(meetings.rows.get(MEETING)).toMatchObject({
      status: 'FAILED_SUMMARY',
      failureReason: 'Summarisation is rate limited right now',
    });
    // The transcript survives a failed summary.
    expect(meetings.rows.get(MEETING)?.hasTranscript).toBe(true);
  });

  it('fails at once on a permanent error', async () => {
    transcribed();
    summariser.outcome = new SummarisationFailed('The summarisation service rejected the API key', false);
    expect(await summarise()).toBe('failed');
    expect(meetings.rows.get(MEETING)?.status).toBe('FAILED_SUMMARY');
  });

  it('fails at once when no summariser is configured', async () => {
    transcribed();
    summariser.available = false;
    expect(await summarise()).toBe('failed');
    expect(meetings.rows.get(MEETING)?.failureReason).toMatch(/not configured/);
  });

  it('says so, rather than inventing a summary, when the recording had no speech', async () => {
    transcribed();
    meetings.transcripts.set(MEETING, []);

    expect(await summarise()).toBe('done');
    expect(meetings.rows.get(MEETING)?.summary).toBe('No speech was detected in this recording.');
    expect(meetings.actionItems.get(MEETING)).toEqual([]);
    expect(summariser.calls).toBe(0);
  });

  it('a retry of a failed summary re-runs only the summary', () => {
    const meeting = transcribed();
    meeting.failSummary('boom', NOW);
    meeting.pullEvents();

    expect(meeting.retry(NOW).unwrap()).toBe('SUMMARISE');
    expect(meeting.status).toBe('SUMMARISING');
    expect(meeting.pullEvents().map((event) => event.eventName)).toEqual(['meetings.summary_requested']);
  });
});
