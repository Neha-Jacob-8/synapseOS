import { describe, expect, it } from 'vitest';
import { MeetingId, UserId } from '../../../shared/kernel';
import { MAX_AUDIO_BYTES } from './audio-format';
import {
  Meeting,
  MeetingIndexable,
  MeetingSummaryRequested,
  MeetingTranscriptionRequested,
} from './meeting.entity';
import { normaliseSegments, transcriptText } from './transcript';

const OWNER = UserId('44444444-4444-4444-8444-444444444444');
const NOW = new Date('2026-12-01T10:00:00.000Z');

const register = (overrides: Partial<Parameters<typeof Meeting.register>[0]> = {}) =>
  Meeting.register({
    id: MeetingId('11111111-1111-4111-8111-111111111111'),
    ownerId: OWNER,
    filename: 'weekly-sync.m4a',
    mimeType: 'audio/x-m4a',
    sizeBytes: 1_000,
    storageKey: 'meetings/owner/meeting',
    now: NOW,
    ...overrides,
  });

const transcribed = (): Meeting => {
  const meeting = register().unwrap();
  meeting.confirmUploaded(NOW);
  meeting.completeTranscription({ detectedLanguage: 'English', durationMs: 60_000, segmentCount: 3, now: NOW });
  meeting.pullEvents();
  return meeting;
};

describe('Meeting', () => {
  describe('register', () => {
    it('defaults the title to the filename without its extension', () => {
      expect(register().unwrap().title).toBe('weekly-sync');
    });

    it('keeps an explicit title, trimmed', () => {
      expect(register({ title: '  Q4 planning  ' }).unwrap().title).toBe('Q4 planning');
    });

    it('rejects a blank title', () => {
      expect(register({ title: '   ' }).unwrapErr().code).toBe('meetings.title_required');
    });

    it('rejects a recording over the size limit', () => {
      expect(register({ sizeBytes: MAX_AUDIO_BYTES + 1 }).unwrapErr().code).toBe('meetings.too_large');
    });

    it('starts awaiting upload, with no transcript', () => {
      const meeting = register().unwrap();
      expect(meeting.status).toBe('AWAITING_UPLOAD');
      expect(meeting.hasTranscript).toBe(false);
    });
  });

  describe('the pipeline', () => {
    it('requests transcription when the upload is confirmed', () => {
      const meeting = register().unwrap();
      expect(meeting.confirmUploaded(NOW).isOk()).toBe(true);
      expect(meeting.status).toBe('TRANSCRIBING');
      expect(meeting.pullEvents()).toEqual([expect.any(MeetingTranscriptionRequested)]);
    });

    it('refuses to confirm twice', () => {
      const meeting = register().unwrap();
      meeting.confirmUploaded(NOW);
      expect(meeting.confirmUploaded(NOW).unwrapErr().code).toBe('meetings.already_uploaded');
    });

    it('is indexable and queues its summary once transcribed', () => {
      const meeting = register().unwrap();
      meeting.confirmUploaded(NOW);
      meeting.pullEvents();

      meeting.completeTranscription({ detectedLanguage: 'English', durationMs: 61_234.6, segmentCount: 12, now: NOW });

      expect(meeting.status).toBe('SUMMARISING');
      expect(meeting.hasTranscript).toBe(true);
      expect(meeting.isProcessing).toBe(true);
      expect(meeting.durationMs).toBe(61_235);
      expect(meeting.transcribedAt).toEqual(NOW);
      expect(meeting.pullEvents()).toEqual([
        expect.any(MeetingIndexable),
        expect.any(MeetingSummaryRequested),
      ]);
    });

    it('becomes READY, and re-indexable, once summarised', () => {
      const meeting = register().unwrap();
      meeting.confirmUploaded(NOW);
      meeting.completeTranscription({ detectedLanguage: null, durationMs: 1_000, segmentCount: 1, now: NOW });
      meeting.pullEvents();

      meeting.completeSummary({ summary: 'Short.', keyPoints: ['One'], now: NOW });

      expect(meeting.status).toBe('READY');
      expect(meeting.isProcessing).toBe(false);
      expect(meeting.summarisedAt).toEqual(NOW);
      expect(meeting.pullEvents()).toEqual([expect.any(MeetingIndexable)]);
    });

    it('retries only a failed meeting — and queues a fresh job when it does', () => {
      const meeting = register().unwrap();
      meeting.confirmUploaded(NOW);
      meeting.pullEvents();

      expect(meeting.retry(NOW).unwrapErr().code).toBe('meetings.not_retryable');

      meeting.failTranscription('Not audio', NOW);
      meeting.pullEvents();
      expect(meeting.retry(NOW).isOk()).toBe(true);
      expect(meeting.status).toBe('TRANSCRIBING');
      expect(meeting.failureReason).toBeNull();
      // Without this event the retry would flip a status and nothing would run.
      expect(meeting.pullEvents()).toEqual([expect.any(MeetingTranscriptionRequested)]);
    });
  });

  describe('update', () => {
    it('re-indexes a transcribed meeting when its title changes', () => {
      const meeting = transcribed();
      meeting.update({ title: 'Renamed' }, NOW);
      expect(meeting.title).toBe('Renamed');
      expect(meeting.pullEvents()).toEqual([expect.any(MeetingIndexable)]);
    });

    it('does not re-index when nothing searchable changed', () => {
      const meeting = transcribed();
      meeting.update({ title: meeting.title, recordedAt: NOW }, NOW);
      expect(meeting.recordedAt).toEqual(NOW);
      expect(meeting.pullEvents()).toEqual([]);
    });

    it('does not index a meeting that has no transcript yet', () => {
      const meeting = register().unwrap();
      meeting.update({ title: 'Renamed' }, NOW);
      expect(meeting.pullEvents()).toEqual([]);
    });
  });
});

describe('transcript', () => {
  it('normalises provider output into ordered, integer, non-empty segments', () => {
    const segments = normaliseSegments([
      { startMs: 5_000.4, endMs: 7_999.6, speaker: null, text: '  second   line ' },
      { startMs: -20, endMs: 1_000, speaker: '  ', text: 'first' },
      { startMs: 3_000, endMs: 3_500, speaker: null, text: '   ' },
      { startMs: 9_000, endMs: 8_000, speaker: 'Ana', text: 'end before start' },
    ]);

    expect(segments).toEqual([
      { startMs: 0, endMs: 1_000, speaker: null, text: 'first' },
      { startMs: 5_000, endMs: 8_000, speaker: null, text: 'second line' },
      { startMs: 9_000, endMs: 9_000, speaker: 'Ana', text: 'end before start' },
    ]);
  });

  it('renders plain text, keeping speaker labels when present', () => {
    expect(
      transcriptText([
        { startMs: 0, endMs: 1, speaker: null, text: 'Hello.' },
        { startMs: 1, endMs: 2, speaker: 'Ana', text: 'Hi.' },
      ]),
    ).toBe('Hello.\nAna: Hi.');
  });
});

describe('transcript corrections and regenerated summaries', () => {
  const LATER = new Date('2026-12-01T11:00:00.000Z');

  const summarised = () => {
    const meeting = register().unwrap();
    meeting.confirmUploaded(NOW);
    meeting.completeTranscription({ detectedLanguage: null, durationMs: 1_000, segmentCount: 1, now: NOW });
    meeting.completeSummary({ summary: 'Short.', keyPoints: [], now: NOW });
    meeting.pullEvents();
    return meeting;
  };

  it('allows corrections once processed, re-indexes, and marks the summary outdated', () => {
    const meeting = summarised();
    expect(meeting.summaryOutdated).toBe(false);

    expect(meeting.correctTranscript(LATER).isOk()).toBe(true);
    expect(meeting.transcriptEditedAt).toEqual(LATER);
    expect(meeting.summaryOutdated).toBe(true);
    expect(meeting.pullEvents()).toEqual([expect.any(MeetingIndexable)]);
  });

  it('refuses corrections while transcribing or summarising', () => {
    const meeting = register().unwrap();
    meeting.confirmUploaded(NOW);
    expect(meeting.correctTranscript(NOW).unwrapErr().code).toBe('meetings.transcript_not_editable');

    meeting.completeTranscription({ detectedLanguage: null, durationMs: 1_000, segmentCount: 1, now: NOW });
    expect(meeting.status).toBe('SUMMARISING');
    expect(meeting.correctTranscript(NOW).unwrapErr().code).toBe('meetings.transcript_not_editable');
  });

  it('regenerates only from a finished meeting, queuing the summary stage alone', () => {
    const meeting = summarised();
    meeting.correctTranscript(LATER);
    meeting.pullEvents();

    expect(meeting.regenerateSummary(LATER).isOk()).toBe(true);
    expect(meeting.status).toBe('SUMMARISING');
    expect(meeting.pullEvents()).toEqual([expect.any(MeetingSummaryRequested)]);
    // Not again while it runs.
    expect(meeting.regenerateSummary(LATER).unwrapErr().code).toBe('meetings.summary_not_regenerable');

    // A new summary written after the corrections is no longer outdated.
    meeting.completeSummary({ summary: 'Corrected.', keyPoints: [], now: new Date('2026-12-01T12:00:00.000Z') });
    expect(meeting.summaryOutdated).toBe(false);
  });
});

describe('validateCorrection', () => {
  it('normalises whitespace and refuses blank or oversized lines', async () => {
    const { validateCorrection } = await import('./transcript');
    expect(validateCorrection('  Sam   will draft it. ').unwrap()).toBe('Sam will draft it.');
    expect(validateCorrection('   ').unwrapErr().code).toBe('meetings.transcript_line_empty');
    expect(validateCorrection('x'.repeat(2_001)).unwrapErr().code).toBe('meetings.transcript_line_too_long');
  });
});
