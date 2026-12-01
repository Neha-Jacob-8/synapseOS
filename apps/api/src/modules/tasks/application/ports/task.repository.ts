import { type TaskId, type WorkspaceScope } from '../../../../shared/kernel';
import type { Task, TaskPriority, TaskStatus } from '../../domain/task.entity';

export interface TaskFilter {
  readonly status?: readonly TaskStatus[];
  readonly priority?: readonly TaskPriority[];
  /** Open tasks whose due date has passed. */
  readonly overdueOnly?: boolean;
  readonly search?: string;
}

export type TaskSortField = 'dueAt' | 'priority' | 'createdAt' | 'updatedAt' | 'title';

export interface TaskQuery {
  readonly filter?: TaskFilter;
  readonly sortBy?: TaskSortField;
  readonly direction?: 'asc' | 'desc';
  readonly limit: number;
  readonly offset: number;
}

export interface TaskPage {
  readonly items: readonly Task[];
  readonly total: number;
}

/**
 * Persistence port for tasks — and the enforcement point for §3.1.
 *
 * EVERY method takes a `WorkspaceScope` as its FIRST parameter, and every
 * implementation derives its `WHERE owner_id = ?` predicate from
 * `scope.subjectUserId`. There is deliberately no method that reaches a task
 * without one, and no method that accepts an owner id directly.
 *
 * That shape is the security property, not a convention:
 *
 *   - A scope cannot be forged. Its constructor is private and `authorize()`
 *     is the only path to one, so holding one proves the permission check ran.
 *   - Because the owner is read OFF the scope rather than passed alongside it,
 *     there is no argument a caller could get wrong. `findById(scope, taskId)`
 *     has no way to express "someone else's task".
 *   - This is what makes the AI layer safe by construction later (§3.1): an
 *     agent tool closes over an authorized scope, and a prompt-injected
 *     instruction to "fetch Priya's tasks" has no parameter to express itself
 *     through. It degrades to a scoped search for that literal string.
 *
 * Adding a method here that takes a `UserId` instead would quietly undo all of
 * it. Don't.
 */
export abstract class TaskRepository {
  abstract findById(scope: WorkspaceScope, id: TaskId): Promise<Task | null>;

  abstract search(scope: WorkspaceScope, query: TaskQuery): Promise<TaskPage>;

  /**
   * Throws `ConflictError` when another task was already created from the
   * same action item — the unique index is what settles a double submit.
   */
  abstract save(scope: WorkspaceScope, task: Task): Promise<void>;

  /** The task this workspace created from a meeting action item, if any. */
  abstract findByActionItem(scope: WorkspaceScope, actionItemId: string): Promise<Task | null>;

  /**
   * Returns false when the task does not exist WITHIN THE SCOPE — which is the
   * same answer as "it belongs to someone else", by design.
   */
  abstract delete(scope: WorkspaceScope, id: TaskId): Promise<boolean>;

  /** Counts by status, for the dashboard. One grouped query, not N counts. */
  abstract countByStatus(scope: WorkspaceScope): Promise<Record<TaskStatus, number>>;
}
