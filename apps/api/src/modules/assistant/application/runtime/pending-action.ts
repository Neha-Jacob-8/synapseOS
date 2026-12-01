import type { TaskPriority } from '../../../tasks/tasks.module';

/**
 * A change an agent wants to make, waiting for the user to confirm it.
 *
 * A closed union, not "a tool name and some JSON": the executor handles
 * exactly these kinds, each mapped to one domain use case, so an agent cannot
 * propose anything the confirmation step does not know how to run — and
 * cannot smuggle a target user in, because no kind has a field for one. The
 * scope used at execution is the confirming request's, never the proposal's.
 */
export type PendingActionDraft =
  | {
      readonly kind: 'create_task';
      readonly summary: string;
      readonly args: {
        readonly title: string;
        readonly description: string | null;
        readonly priority: TaskPriority | null;
        readonly dueAt: string | null;
      };
    }
  | {
      readonly kind: 'update_task_priority';
      readonly summary: string;
      readonly args: { readonly taskId: string; readonly priority: TaskPriority };
    }
  | {
      readonly kind: 'complete_task';
      readonly summary: string;
      readonly args: { readonly taskId: string };
    };

export type PendingActionKind = PendingActionDraft['kind'];

export type ProposedAction = PendingActionDraft & { readonly id: string };
