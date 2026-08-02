import { z } from 'zod';

/**
 * Transcription job contract — the boundary between `apps/api` (TypeScript) and
 * `apps/transcription-worker` (Python). See IMPLEMENTATION_PLAN.md §2.6.
 *
 * The Python side validates the same shape with pydantic. CI checks the two stay
 * in sync; changing this file without the Python counterpart is a build failure.
 */

export const transcriptionJobPayloadSchema = z.object({
  /** Idempotency key. Handlers are keyed on (meetingId, stage) — see §3.2. */
  meetingId: z.string().uuid(),
  /** Owner, carried for worker-side logging and object-key derivation only.
   *  NOT an authorization input: the worker never queries workspace data. */
  ownerId: z.string().uuid(),
  /** Object storage key of the uploaded audio. */
  audioObjectKey: z.string().min(1),
  /** Source content type, used to pick the decoder. */
  mimeType: z.string().min(1),
  /** BCP-47 hint; null lets the model auto-detect. */
  languageHint: z.string().nullable().default(null),
});

export type TranscriptionJobPayload = z.infer<typeof transcriptionJobPayloadSchema>;

export const transcriptionSegmentSchema = z.object({
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  speaker: z.string().nullable(),
  text: z.string(),
});

export type TranscriptionSegment = z.infer<typeof transcriptionSegmentSchema>;

export const transcriptionJobResultSchema = z.object({
  meetingId: z.string().uuid(),
  detectedLanguage: z.string().nullable(),
  durationMs: z.number().int().nonnegative(),
  segments: z.array(transcriptionSegmentSchema),
});

export type TranscriptionJobResult = z.infer<typeof transcriptionJobResultSchema>;
