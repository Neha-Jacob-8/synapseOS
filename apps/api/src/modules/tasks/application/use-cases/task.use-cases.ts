import { Injectable } from '@nestjs/common';
import {
  Clock,
  IdGenerator,
  NotFoundError,
  TaskId,
  err,
  ok,
  type DomainError,
  type Result,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import { Task, type TaskPriority, type TaskStatus } from '../../domain/task.entity';
import {
  TaskRepository,
  type TaskPage,
  type TaskQuery,
} from '../ports/task.repository';

/**
 * Task use cases.
 *
 * Every one takes an authorized `WorkspaceScope` and hands it straight to the
 * repository. None of them looks up an owner, compares user ids, or decides
 * who may see what — that decision was made once, in the guard, and the scope
 * is the receipt. A use case that re-derived it would be a second place for
 * the rule to live, and eventually a second place for it to be wrong.
 *
 * Grouped in one file because they are variations on a theme; the moment one
 * needs collaborators of its own it moves to its own file.
 */

export interface CreateTaskInput {
  readonly title: string;
  readonly description?: string | null;
  readonly priority?: TaskPriority;
  readonly dueAt?: Date | null;
  /**
   * Set when the task is accepted from a meeting action item (Phase 6b). Makes
   * creation idempotent: if this workspace already has a task from that item,
   * it is returned instead of a second one being created.
   */
  readonly createdFromActionItemId?: string;
}

export interface UpdateTaskInput {
  readonly title?: string;
  readonly description?: string | null;
  readonly priority?: TaskPriority;
  /** `null` clears the due date; omitted leaves it alone. */
  readonly dueAt?: Date | null;
}

@Injectable()
export class CreateTaskUseCase {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(scope: WorkspaceScope, input: CreateTaskInput): Promise<Result<Task, DomainError>> {
    if (input.createdFromActionItemId !== undefined) {
      // A previous attempt created the task and then failed before the
      // caller recorded it. Hand that task back rather than duplicating it.
      const existing = await this.tasks.findByActionItem(scope, input.createdFromActionItemId);
      if (existing !== null) return ok(existing);
    }

    /**
     * The owner comes from the SCOPE, never from the request body. There is no
     * `ownerId` field on the create DTO, so "create a task for someone else"
     * is not expressible — which is what makes it safe when an LLM is the one
     * filling in the arguments (§3.1).
     */
    const task = Task.create({
      id: TaskId(this.ids.uuid()),
      ownerId: scope.subjectUserId,
      title: input.title,
      description: input.description ?? null,
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      dueAt: input.dueAt ?? null,
      createdFromActionItemId: input.createdFromActionItemId ?? null,
      now: this.clock.now(),
    });

    if (task.isErr()) return err(task.unwrapErr());

    await this.tasks.save(scope, task.unwrap());
    return ok(task.unwrap());
  }
}

@Injectable()
export class ListTasksUseCase {
  constructor(private readonly tasks: TaskRepository) {}

  execute(scope: WorkspaceScope, query: TaskQuery): Promise<TaskPage> {
    return this.tasks.search(scope, query);
  }
}

@Injectable()
export class GetTaskUseCase {
  constructor(private readonly tasks: TaskRepository) {}

  async execute(scope: WorkspaceScope, id: TaskId): Promise<Result<Task, DomainError>> {
    const task = await this.tasks.findById(scope, id);
    // Out of scope and non-existent are the same answer. A 404 that only
    // appears for other people's tasks would let anyone probe for ids.
    return task === null ? err(new NotFoundError('Task', 'tasks.not_found')) : ok(task);
  }
}

@Injectable()
export class UpdateTaskUseCase {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: TaskId,
    input: UpdateTaskInput,
  ): Promise<Result<Task, DomainError>> {
    const task = await this.tasks.findById(scope, id);
    if (task === null) return err(new NotFoundError('Task', 'tasks.not_found'));

    const now = this.clock.now();

    if (input.title !== undefined) {
      const renamed = task.rename(input.title, now);
      if (renamed.isErr()) return err(renamed.unwrapErr());
    }
    if (input.description !== undefined) {
      const described = task.describe(input.description, now);
      if (described.isErr()) return err(described.unwrapErr());
    }
    if (input.priority !== undefined) task.prioritise(input.priority, now);
    if (input.dueAt !== undefined) task.schedule(input.dueAt, now);

    await this.tasks.save(scope, task);
    return ok(task);
  }
}

@Injectable()
export class ChangeTaskStatusUseCase {
  constructor(
    private readonly tasks: TaskRepository,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: TaskId,
    status: TaskStatus,
  ): Promise<Result<Task, DomainError>> {
    const task = await this.tasks.findById(scope, id);
    if (task === null) return err(new NotFoundError('Task', 'tasks.not_found'));

    // The entity owns the state machine; the use case only sequences the work.
    const moved = task.transitionTo(status, this.clock.now());
    if (moved.isErr()) return err(moved.unwrapErr());

    await this.tasks.save(scope, task);
    return ok(task);
  }
}

@Injectable()
export class DeleteTaskUseCase {
  constructor(private readonly tasks: TaskRepository) {}

  async execute(scope: WorkspaceScope, id: TaskId): Promise<Result<void, DomainError>> {
    const deleted = await this.tasks.delete(scope, id);
    return deleted ? ok(undefined) : err(new NotFoundError('Task', 'tasks.not_found'));
  }
}

@Injectable()
export class SummariseTasksUseCase {
  constructor(private readonly tasks: TaskRepository) {}

  execute(scope: WorkspaceScope): Promise<Record<TaskStatus, number>> {
    return this.tasks.countByStatus(scope);
  }
}
