import { z } from 'zod';

/**
 * Meeting pipeline job payloads (§3.2).
 *
 * One job per STAGE, like documents. Transcription is the slow, expensive,
 * failure-prone step; the stages after it (summary and action items, Phase 6b)
 * are cheap LLM calls. A transient error in a later stage must never
 * re-transcribe an hour of audio, so each stage persists its output and
 * records the event that queues the next.
 *
 * Payloads carry IDENTIFIERS, never content: a transcript does not belong in
 * Redis, where nothing enforces workspace scope.
 */

export const MEETING_STAGES = ['TRANSCRIBE', 'SUMMARISE'] as const;
export type MeetingStage = (typeof MEETING_STAGES)[number];

export const meetingProcessingJobSchema = z.object({
  meetingId: z.string().uuid(),
  /**
   * Carried so the worker can rebuild the request's (id, owner) predicate. A
   * worker has no HTTP request to derive a scope from.
   */
  ownerId: z.string().uuid(),
  stage: z.enum(MEETING_STAGES),
  correlationId: z.string().nullable(),
});

export type MeetingProcessingJob = z.infer<typeof meetingProcessingJobSchema>;

/**
 * Idempotency key: delivery is at-least-once, so (meeting, stage) collapses a
 * duplicate enqueue into the job already queued.
 */
export const meetingJobId = (meetingId: string, stage: MeetingStage): string =>
  // Hyphens, not colons: BullMQ rejects custom job ids containing `:`.
  `meeting-${meetingId}-${stage.toLowerCase()}`;
