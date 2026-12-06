import { ValidationError, err, ok, type Result } from '../../../shared/kernel';

/**
 * One timestamped stretch of speech.
 *
 * `speaker` is null today: Groq's Whisper does not diarize. The field exists so
 * a provider that does can fill it without a schema change, and so the UI is
 * built to show it from the start.
 */
export interface TranscriptSegment {
  readonly startMs: number;
  readonly endMs: number;
  readonly speaker: string | null;
  readonly text: string;
}

/**
 * Clean up what a transcription provider returned.
 *
 * Providers are external input. Whisper in particular emits empty segments
 * over silence, occasionally an end before its start, and timestamps as
 * fractional seconds. This turns that into something the rest of the system
 * can rely on: integer milliseconds, non-negative, ordered, never empty.
 */
export const normaliseSegments = (
  segments: readonly TranscriptSegment[],
): TranscriptSegment[] =>
  segments
    .map((segment) => {
      const startMs = Math.max(0, Math.round(segment.startMs));
      const endMs = Math.max(startMs, Math.round(segment.endMs));
      const speaker = segment.speaker?.trim() || null;
      return { startMs, endMs, speaker, text: segment.text.replace(/\s+/g, ' ').trim() };
    })
    .filter((segment) => segment.text !== '')
    .sort((a, b) => a.startMs - b.startMs);

/**
 * The transcript as plain text — what search indexes and what the 6b summary
 * stage will read. Speaker labels are kept when present, because "who said it"
 * is part of the content.
 */
export const transcriptText = (segments: readonly TranscriptSegment[]): string =>
  segments
    .map((segment) => (segment.speaker === null ? segment.text : `${segment.speaker}: ${segment.text}`))
    .join('\n');

/** A stored line, as read back: its position, and whether a person corrected it. */
export interface TranscriptLine extends TranscriptSegment {
  readonly position: number;
  /** What transcription produced, when the line has been corrected; else null. */
  readonly originalText: string | null;
  readonly editedAt: Date | null;
}

export const MAX_CORRECTION_LENGTH = 2_000;

/**
 * A manual correction to one line. Whitespace is normalised the same way as
 * transcription output; a blank line is refused rather than stored, because a
 * transcript line that says nothing is indistinguishable from a deleted one.
 */
export const validateCorrection = (raw: string): Result<string, ValidationError> => {
  const text = raw.replace(/\s+/g, ' ').trim();
  if (text === '') {
    return err(new ValidationError('A transcript line cannot be empty', 'meetings.transcript_line_empty'));
  }
  if (text.length > MAX_CORRECTION_LENGTH) {
    return err(
      new ValidationError(
        `A transcript line can be at most ${MAX_CORRECTION_LENGTH} characters`,
        'meetings.transcript_line_too_long',
      ),
    );
  }
  return ok(text);
};
