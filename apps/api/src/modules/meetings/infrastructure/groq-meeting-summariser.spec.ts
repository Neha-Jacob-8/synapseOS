import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../../shared/config/config.module';
import { SummarisationFailed } from '../application/ports/meeting.ports';
import {
  GroqMeetingSummariser,
  formatTimestamp,
  parseFullSummary,
  parseTimestamp,
} from './groq-meeting-summariser';

const config = (values: Record<string, string | undefined>): AppConfig =>
  ({ get: (key: string) => values[key] }) as unknown as AppConfig;

/** Replaces the SDK call with a script, so the request flow runs without a network. */
const withScriptedReplies = (replies: string[]) => {
  const summariser = new GroqMeetingSummariser(config({ GROQ_API_KEY: 'gsk_test', GROQ_MODEL: 'test-model' }));
  const prompts: string[] = [];
  (summariser as unknown as { client: unknown }).client = {
    chat: {
      completions: {
        create: async (request: { messages: Array<{ content: string }> }) => {
          prompts.push(request.messages[1]!.content);
          return { choices: [{ message: { content: replies.shift() ?? '' } }] };
        },
      },
    },
  };
  return { summariser, prompts };
};

describe('timestamps', () => {
  it('formats and parses the forms the model is shown and replies with', () => {
    expect(formatTimestamp(65_400)).toBe('01:05');
    expect(formatTimestamp(3_723_000)).toBe('1:02:03');
    expect(parseTimestamp('[01:05]')).toBe(65_000);
    expect(parseTimestamp('1:02:03')).toBe(3_723_000);
    expect(parseTimestamp('about a minute in')).toBeNull();
    expect(parseTimestamp(65)).toBeNull();
  });
});

describe('parseFullSummary', () => {
  it('validates the shape rather than trusting JSON mode', () => {
    const parsed = parseFullSummary(
      'Here you go:\n```json\n{"summary": " Short. ", "keyPoints": ["A", "", 3], ' +
        '"actionItems": [{"description": "Do it", "assignee": "null", "due": "", "timestamp": "[00:42]"}, ' +
        '{"assignee": "Sam"}, "junk"]}\n```',
    );
    expect(parsed).toEqual({
      summary: 'Short.',
      keyPoints: ['A'],
      actionItems: [{ description: 'Do it', assigneeName: null, dueHint: null, sourceStartMs: 42_000 }],
    });
  });

  it('throws a retryable failure for a reply with no summary', () => {
    const attempt = () => parseFullSummary('{"keyPoints": []}');
    expect(attempt).toThrow(SummarisationFailed);
    try {
      attempt();
    } catch (error) {
      expect((error as SummarisationFailed).retryable).toBe(true);
    }
  });
});

describe('GroqMeetingSummariser', () => {
  it('is unavailable without a key', () => {
    expect(new GroqMeetingSummariser(config({ GROQ_MODEL: 'test-model' })).isAvailable).toBe(false);
  });

  it('summarises a normal meeting in one request, with timestamped lines', async () => {
    const { summariser, prompts } = withScriptedReplies([
      '{"summary": "Sync.", "keyPoints": [], "actionItems": []}',
    ]);
    const result = await summariser.summarise({
      title: 'Sync',
      recordedAt: null,
      segments: [{ startMs: 65_000, endMs: 70_000, speaker: null, text: 'Sam will draft it.' }],
    });

    expect(result.summary).toBe('Sync.');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('[01:05] Sam will draft it.');
  });

  it('splits a long meeting into parts, keeps every part\'s action items, and merges the notes', async () => {
    // ~120k characters: over the single-request limit, so three parts.
    const segments = Array.from({ length: 1_200 }, (_, index) => ({
      startMs: index * 3_000,
      endMs: index * 3_000 + 2_500,
      speaker: null,
      text: `Line ${index} `.padEnd(90, 'x'),
    }));
    const { summariser, prompts } = withScriptedReplies([
      '{"notes": ["Part one"], "actionItems": [{"description": "First", "timestamp": "00:30"}]}',
      '{"notes": ["Part two"], "actionItems": []}',
      '{"notes": ["Part three"], "actionItems": [{"description": "Last", "assignee": "Priya"}]}',
      '{"summary": "A long meeting.", "keyPoints": ["Three parts"]}',
    ]);

    const result = await summariser.summarise({ title: 'All hands', recordedAt: null, segments });

    expect(prompts).toHaveLength(4);
    expect(prompts[0]).toContain('part 1 of 3');
    expect(prompts[3]).toContain('- Part one\n- Part two\n- Part three');
    expect(result).toEqual({
      summary: 'A long meeting.',
      keyPoints: ['Three parts'],
      actionItems: [
        { description: 'First', assigneeName: null, dueHint: null, sourceStartMs: 30_000 },
        { description: 'Last', assigneeName: 'Priya', dueHint: null, sourceStartMs: null },
      ],
    });
  });
});
