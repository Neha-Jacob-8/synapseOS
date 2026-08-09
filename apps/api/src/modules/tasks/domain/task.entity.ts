import {
  ConflictError,
  DomainEvent,
  AggregateRoot,
  TaskId,
  ValidationError,
  err,
  ok,
  type Result,
  type UserId,
} from '../../../shared/kernel';

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/**
 * Which transitions are legal.
 *
 * A table rather than a chain of `if`s: the whole state machine is readable at
 * a glance, and an illegal transition is a missing entry rather than a missing
 * branch somebody has to notice.
 *
 * DONE and CANCELLED are not terminal — work gets reopened, and a task
 * cancelled by mistake should not need recreating from scratch.
 */
const ALLOWED_TRANSITIONS: Readonly<Record<TaskStatus, readonly TaskStatus[]>> = Object.freeze({
  TODO: ['IN_PROGRESS', 'DONE', 'CANCELLED'],
  IN_PROGRESS: ['TODO', 'DONE', 'CANCELLED'],
  DONE: ['TODO', 'IN_PROGRESS'],
  CANCELLED: ['TODO'],
});

export class TaskCreated extends DomainEvent {
  readonly eventName = 'tasks.created';

  constructor(
    readonly taskId: TaskId,
    readonly ownerId: UserId,
    readonly title: string,
    occurredAt: Date,
  ) {
    // The injected clock's time, not `new Date()`: an event stamped with wall
    // clock while the aggregate used a fixed clock is untestable and, worse,
    // orders wrongly against the row it describes.
    super({ occurredAt });
  }
}

/**
 * Any change to a task's searchable content.
 *
 * Distinct from TaskCreated/TaskCompleted, which are business facts other
 * modules may care about. This one exists so the search index can be rebuilt —
 * without it, renaming a task leaves the index describing the old title
 * indefinitely, and nothing looks broken.
 */
export class TaskChanged extends DomainEvent {
  readonly eventName = 'tasks.changed';

  constructor(
    readonly taskId: TaskId,
    readonly ownerId: UserId,
    occurredAt: Date,
  ) {
    super({ occurredAt });
  }
}

export class TaskCompleted extends DomainEvent {
  readonly eventName = 'tasks.completed';

  constructor(
    readonly taskId: TaskId,
    readonly ownerId: UserId,
    readonly completedAt: Date,
  ) {
    super({ occurredAt: completedAt });
  }
}

export interface TaskSnapshot {
  readonly id: TaskId;
  readonly ownerId: UserId;
  readonly title: string;
  readonly description: string | null;
  readonly status: TaskStatus;
  readonly priority: TaskPriority;
  readonly dueAt: Date | null;
  readonly completedAt: Date | null;
  readonly createdFromActionItemId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * A unit of work owned by exactly one employee.
 *
 * The reference module (Phase 3): every later module copies this shape, so the
 * layering here is deliberately uniform rather than optimised for how little
 * logic a task actually has.
 *
 * `ownerId` is `readonly` and there is no setter. Reassignment, when it
 * arrives, will be an explicit named operation with its own authorization —
 * not a field on an update DTO (§1.3 invariant 1). A generic "update owner"
 * path is how workspace data quietly changes hands.
 */
export class Task extends AggregateRoot {
  private constructor(
    readonly id: TaskId,
    readonly ownerId: UserId,
    private _title: string,
    private _description: string | null,
    private _status: TaskStatus,
    private _priority: TaskPriority,
    private _dueAt: Date | null,
    private _completedAt: Date | null,
    readonly createdFromActionItemId: string | null,
    readonly createdAt: Date,
    private _updatedAt: Date,
  ) {
    super();
  }

  get title(): string {
    return this._title;
  }
  get description(): string | null {
    return this._description;
  }
  get status(): TaskStatus {
    return this._status;
  }
  get priority(): TaskPriority {
    return this._priority;
  }
  get dueAt(): Date | null {
    return this._dueAt;
  }
  get completedAt(): Date | null {
    return this._completedAt;
  }
  get updatedAt(): Date {
    return this._updatedAt;
  }

  get isOpen(): boolean {
    return this._status === 'TODO' || this._status === 'IN_PROGRESS';
  }

  /** Overdue only applies to open work — a finished task is never late. */
  isOverdue(now: Date): boolean {
    return this.isOpen && this._dueAt !== null && this._dueAt.getTime() < now.getTime();
  }

  static create(input: {
    id: TaskId;
    ownerId: UserId;
    title: string;
    description?: string | null;
    priority?: TaskPriority;
    dueAt?: Date | null;
    createdFromActionItemId?: string | null;
    now: Date;
  }): Result<Task, ValidationError> {
    const title = normaliseTitle(input.title);
    if (title.isErr()) return err(title.unwrapErr());

    const description = normaliseDescription(input.description ?? null);
    if (description.isErr()) return err(description.unwrapErr());

    const task = new Task(
      input.id,
      input.ownerId,
      title.unwrap(),
      description.unwrap(),
      'TODO',
      input.priority ?? 'MEDIUM',
      input.dueAt ?? null,
      null,
      input.createdFromActionItemId ?? null,
      input.now,
      input.now,
    );

    task.recordEvent(new TaskCreated(task.id, task.ownerId, task.title, input.now));
    return ok(task);
  }

  static fromSnapshot(snapshot: TaskSnapshot): Task {
    return new Task(
      snapshot.id,
      snapshot.ownerId,
      snapshot.title,
      snapshot.description,
      snapshot.status,
      snapshot.priority,
      snapshot.dueAt,
      snapshot.completedAt,
      snapshot.createdFromActionItemId,
      snapshot.createdAt,
      snapshot.updatedAt,
    );
  }

  rename(title: string, now: Date): Result<void, ValidationError> {
    const next = normaliseTitle(title);
    if (next.isErr()) return err(next.unwrapErr());
    this._title = next.unwrap();
    this.touch(now);
    return ok(undefined);
  }

  describe(description: string | null, now: Date): Result<void, ValidationError> {
    const next = normaliseDescription(description);
    if (next.isErr()) return err(next.unwrapErr());
    this._description = next.unwrap();
    this.touch(now);
    return ok(undefined);
  }

  prioritise(priority: TaskPriority, now: Date): void {
    this._priority = priority;
    this.touch(now);
  }

  schedule(dueAt: Date | null, now: Date): void {
    // Deliberately allows a due date in the past: back-filling a task you
    // should have done last week is legitimate, and rejecting it just makes
    // people lie about the date.
    this._dueAt = dueAt;
    this.touch(now);
  }

  /**
   * The only way status changes.
   *
   * `completedAt` is derived here rather than passed in, so it cannot drift
   * out of step with the status — a task marked DONE with no completion time,
   * or a reopened task still carrying one, is unrepresentable.
   */
  transitionTo(status: TaskStatus, now: Date): Result<void, ConflictError> {
    if (status === this._status) {
      return err(
        new ConflictError(`Task is already ${status}`, 'tasks.status_unchanged', {
          status,
        }),
      );
    }

    if (!ALLOWED_TRANSITIONS[this._status].includes(status)) {
      return err(
        new ConflictError(
          `A ${this._status} task cannot move to ${status}`,
          'tasks.invalid_transition',
          { from: this._status, to: status },
        ),
      );
    }

    this._status = status;

    if (status === 'DONE') {
      this._completedAt = now;
      this.recordEvent(new TaskCompleted(this.id, this.ownerId, now));
    } else {
      this._completedAt = null;
    }

    this.touch(now);
    return ok(undefined);
  }

  /**
   * Every mutator funnels through here, so this is the one place that can
   * guarantee the search index hears about a change without each new field
   * remembering to emit something.
   *
   * `hasPendingEvents` does double duty as the guard. It means:
   *
   *   - a use case editing three fields records ONE TaskChanged, not three;
   *   - `transitionTo` to DONE records TaskCompleted and NOT also TaskChanged,
   *     because the more specific event was already recorded — every
   *     tasks.* event routes to the indexer, so the second would be a
   *     duplicate job describing the same final state.
   *
   * A transition with no event of its own (reopening to IN_PROGRESS) still
   * records TaskChanged, which is exactly what the index needs.
   */
  private touch(now: Date): void {
    this._updatedAt = now;
    if (!this.hasPendingEvents) {
      this.recordEvent(new TaskChanged(this.id, this.ownerId, now));
    }
  }
}

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 10_000;

const normaliseTitle = (raw: string): Result<string, ValidationError> => {
  const title = raw.trim();
  if (title.length === 0) {
    return err(new ValidationError('Title is required', 'tasks.title_required'));
  }
  if (title.length > MAX_TITLE) {
    return err(
      new ValidationError(`Title must be at most ${MAX_TITLE} characters`, 'tasks.title_too_long'),
    );
  }
  return ok(title);
};

const normaliseDescription = (raw: string | null): Result<string | null, ValidationError> => {
  if (raw === null) return ok(null);
  const description = raw.trim();
  if (description.length === 0) return ok(null);
  if (description.length > MAX_DESCRIPTION) {
    return err(
      new ValidationError(
        `Description must be at most ${MAX_DESCRIPTION} characters`,
        'tasks.description_too_long',
      ),
    );
  }
  return ok(description);
};
