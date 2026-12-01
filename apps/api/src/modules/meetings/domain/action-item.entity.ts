import {
  AggregateRoot,
  ConflictError,
  type ActionItemId,
  type MeetingId,
  type Result,
  type TaskId,
  type UserId,
  err,
  ok,
} from '../../../shared/kernel';

export const ACTION_ITEM_STATUSES = ['PROPOSED', 'ACCEPTED', 'DISCARDED'] as const;
export type ActionItemStatus = (typeof ACTION_ITEM_STATUSES)[number];

export const MAX_ACTION_ITEM_LENGTH = 1_000;
export const MAX_ASSIGNEE_LENGTH = 120;
export const MAX_DUE_HINT_LENGTH = 120;

/** What the summariser proposes, before it is a row. */
export interface ProposedActionItem {
  readonly description: string;
  readonly assigneeName: string | null;
  readonly dueHint: string | null;
  readonly sourceStartMs: number | null;
}

export interface ActionItemSnapshot extends ProposedActionItem {
  readonly id: ActionItemId;
  readonly meetingId: MeetingId;
  readonly ownerId: UserId;
  readonly position: number;
  readonly status: ActionItemStatus;
  readonly taskId: TaskId | null;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
}

/**
 * Follow-up work the model found in a meeting, awaiting the uploader.
 *
 * The item is the meeting's record of what was said; accepting it creates a
 * task, it does not BECOME one. That is why it survives the task being
 * deleted — still ACCEPTED, `taskId` now null — and why an edit made while
 * accepting changes the task, not this record (§1.3 invariant 3).
 *
 * `assigneeName` is whatever name the transcript attached to the work. It is
 * shown, never acted on: the task is always the uploader's (§1.3 invariant 2).
 * Turning "Sam will draft the runbook" into a task in Sam's workspace would
 * let anyone who uploads a recording write into a colleague's workspace.
 */
export class ActionItem extends AggregateRoot {
  private constructor(
    readonly id: ActionItemId,
    readonly meetingId: MeetingId,
    readonly ownerId: UserId,
    readonly position: number,
    readonly description: string,
    readonly assigneeName: string | null,
    readonly dueHint: string | null,
    readonly sourceStartMs: number | null,
    private _status: ActionItemStatus,
    private _taskId: TaskId | null,
    readonly createdAt: Date,
    private _resolvedAt: Date | null,
  ) {
    super();
  }

  get status(): ActionItemStatus {
    return this._status;
  }
  get taskId(): TaskId | null {
    return this._taskId;
  }
  get resolvedAt(): Date | null {
    return this._resolvedAt;
  }

  static fromSnapshot(snapshot: ActionItemSnapshot): ActionItem {
    return new ActionItem(
      snapshot.id,
      snapshot.meetingId,
      snapshot.ownerId,
      snapshot.position,
      snapshot.description,
      snapshot.assigneeName,
      snapshot.dueHint,
      snapshot.sourceStartMs,
      snapshot.status,
      snapshot.taskId,
      snapshot.createdAt,
      snapshot.resolvedAt,
    );
  }

  /**
   * A discarded item can still be accepted — people change their minds. An
   * accepted one cannot be accepted again: that would be a second task for
   * the same piece of work.
   */
  ensureAcceptable(): Result<void, ConflictError> {
    if (this._status === 'ACCEPTED') {
      return err(
        new ConflictError('This action item was already accepted', 'meetings.action_item_already_accepted'),
      );
    }
    return ok(undefined);
  }

  accept(taskId: TaskId, now: Date): Result<void, ConflictError> {
    const acceptable = this.ensureAcceptable();
    if (acceptable.isErr()) return acceptable;

    this._status = 'ACCEPTED';
    this._taskId = taskId;
    this._resolvedAt = now;
    return ok(undefined);
  }

  discard(now: Date): Result<void, ConflictError> {
    if (this._status === 'ACCEPTED') {
      return err(
        new ConflictError(
          'An accepted action item cannot be discarded; delete its task instead',
          'meetings.action_item_already_accepted',
        ),
      );
    }
    this._status = 'DISCARDED';
    this._resolvedAt = now;
    return ok(undefined);
  }
}

/**
 * Clean up what the model proposed before it is stored.
 *
 * The model's output is untrusted input like any other: lengths are capped to
 * the columns, blanks and exact duplicates dropped, and a timestamp is kept
 * only if it is a plausible offset into this recording.
 */
export const normaliseProposedItems = (
  items: readonly ProposedActionItem[],
  durationMs: number | null,
): ProposedActionItem[] => {
  const seen = new Set<string>();
  const result: ProposedActionItem[] = [];

  for (const item of items) {
    const description = item.description.replace(/\s+/g, ' ').trim().slice(0, MAX_ACTION_ITEM_LENGTH);
    if (description === '') continue;

    const key = description.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const start = item.sourceStartMs;
    const validStart =
      start !== null &&
      Number.isFinite(start) &&
      start >= 0 &&
      (durationMs === null || start <= durationMs);

    result.push({
      description,
      assigneeName: clean(item.assigneeName, MAX_ASSIGNEE_LENGTH),
      dueHint: clean(item.dueHint, MAX_DUE_HINT_LENGTH),
      sourceStartMs: validStart ? Math.round(start) : null,
    });
  }
  return result;
};

const clean = (value: string | null, max: number): string | null => {
  if (value === null) return null;
  const trimmed = value.replace(/\s+/g, ' ').trim().slice(0, max);
  return trimmed === '' ? null : trimmed;
};
