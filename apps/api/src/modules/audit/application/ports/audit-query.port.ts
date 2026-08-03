import type { UserId } from '../../../../shared/kernel';

export interface AuditEntryView {
  readonly id: string;
  readonly action: string;
  readonly actorUserId: UserId;
  readonly actorDisplayName: string;
  readonly subjectUserId: UserId | null;
  readonly subjectDisplayName: string | null;
  readonly justification: string | null;
  readonly correlationId: string | null;
  readonly occurredAt: Date;
}

export interface AuditQueryFilter {
  readonly subjectUserId?: UserId;
  readonly actorUserId?: UserId;
  readonly limit: number;
  /** Opaque cursor — the `occurredAt` of the last row seen. */
  readonly before?: Date;
}

/**
 * Read side of the trail.
 *
 * Separate from `AuditTrail` (the write side, in the kernel) because the two
 * have different audiences and different constraints: writes are called from
 * the authorization path and must be minimal, reads are called from one
 * Admin-only screen and want display names joined in.
 */
export abstract class AuditQuery {
  abstract list(filter: AuditQueryFilter): Promise<readonly AuditEntryView[]>;
}
