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
