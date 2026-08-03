/**
 * WorkspaceScope — the most important primitive in the codebase (§3.1).
 *
 * It answers one question: *whose workspace data is this request allowed to
 * touch?* Every repository method that reads or writes personal workspace
 * content takes one as its first parameter and derives its `WHERE owner_id = ?`
 * predicate from `subjectUserId`. There is no repository method that reaches
 * workspace content without a scope.
 *
 * That is what makes "an employee's assistant only sees their own data" a
 * property of the architecture rather than a rule each endpoint — and each LLM
 * tool call — has to remember. The AI never self-restricts; the query does.
 *
 * WHY IT LIVES IN THE KERNEL
 * Every module's `domain/` layer needs this type, and `shared/kernel` is the
 * only thing `domain/` is permitted to import (see eslint.config.mjs). The two
 * ports below live here for the same reason. Their implementations live in the
 * audit and identity modules' infrastructure layers, where they belong.
 */

import type { AccessPolicy, AuthenticatedActor, Role } from './authority';
import { ForbiddenError, NotFoundError, type DomainError } from './errors';
import type { UserId } from './identifiers';
import { err, ok, type Result } from './result';

/**
 * Why this scope exists. Recorded on the scope itself so a downstream layer can
 * tell "reading my own data" from "HR reading someone else's" without
 * re-deriving the decision — re-deriving is how the two drift apart.
 */
export type GrantReason = 'SELF' | 'HR_ELEVATED';

/** What the audit module must record. Implemented in `modules/audit`. */
export interface ElevatedAccessRecord {
  readonly actorUserId: UserId;
  readonly subjectUserId: UserId;
  readonly justification: string | undefined;
}

/**
 * Everything else worth an accountability record. Mirrors the `AuditAction`
 * enum in the Prisma schema; elevated access is excluded because it has its own
 * method with a stronger guarantee.
 */
export type AuditableAction =
  | 'ACCOUNT_CREATED'
  | 'ACCOUNT_ACTIVATED'
  | 'ACCOUNT_DEACTIVATED'
  | 'CREDENTIAL_RESET'
  | 'PASSWORD_CHANGED'
  | 'SESSION_REUSE_DETECTED';

export interface AuditRecord {
  readonly action: AuditableAction;
  readonly actorUserId: UserId;
  readonly subjectUserId?: UserId;
  /** Never workspace content — the trail records that something happened. */
  readonly metadata?: Record<string, unknown>;
}

export abstract class AuditTrail {
  /**
   * Must durably persist before returning. `WorkspaceScope.authorize()` treats
   * a rejected promise as a denial — see the note at that call site. This is
   * the only audit write in the system that gates the operation it records.
   */
  abstract recordElevatedAccess(record: ElevatedAccessRecord): Promise<void>;

  /**
   * Everything else. Callers decide how to handle failure; for actions that
   * have already taken effect (a revocation, a completed password change) the
   * right response is to log, not to unwind.
   */
  abstract record(entry: AuditRecord): Promise<void>;
}

/**
 * The minimum the authorization check needs to know about the subject.
 * Implemented in `modules/identity`.
 */
export abstract class SubjectDirectory {
  /** Returns null when no active account exists for that id. */
  abstract activeRoleOf(userId: UserId): Promise<Role | null>;
}

export interface AuthorizeInput {
  readonly actor: AuthenticatedActor;
  /** Whose workspace the caller is asking to read. */
  readonly subjectUserId: UserId;
  readonly policy: AccessPolicy;
  readonly directory: SubjectDirectory;
  readonly audit: AuditTrail;
  /** Free text from the caller, stored on the audit entry. Elevated access only. */
  readonly justification?: string;
}

export class WorkspaceScope {
  /**
   * Private, and it is the entire security argument. `authorize()` below is the
   * only path to an instance, so possessing a WorkspaceScope is proof the
   * permission check ran and — for elevated access — that the audit entry was
   * written.
   *
   * There is deliberately no `withSubject()`, no `elevate()`, and no setter. A
   * scope that can be widened after construction is a scope whose provenance
   * you have to trace by hand at every call site.
   */
  private constructor(
    readonly subjectUserId: UserId,
    readonly actorUserId: UserId,
    readonly grantReason: GrantReason,
  ) {
    Object.freeze(this);
  }

  /** True when the actor is reading their own workspace. */
  get isSelf(): boolean {
    return this.grantReason === 'SELF';
  }

  /**
   * The ONLY constructor.
   *
   * Called exactly once per request, in the guard. Use cases and repositories
   * receive the resulting scope — they never call this themselves, which is
   * what keeps the number of places authorization happens equal to one.
   */
  static async authorize(input: AuthorizeInput): Promise<Result<WorkspaceScope, DomainError>> {
    const { actor, subjectUserId, policy, directory, audit, justification } = input;

    // Fast path: your own workspace. No capability needed, nothing audited —
    // auditing every self-read would bury the elevated grants that matter.
    if (actor.userId === subjectUserId) {
      return ok(new WorkspaceScope(subjectUserId, actor.userId, 'SELF'));
    }

    /**
     * Cross-subject access failures return NOT_FOUND, not FORBIDDEN (see the
     * note on ForbiddenError). A 403 here would confirm the account exists,
     * turning this endpoint into an employee-directory oracle for anyone with a
     * login. Same response whether the subject is absent or off-limits.
     */
    const deny = (): Result<WorkspaceScope, DomainError> =>
      err(new NotFoundError('Workspace', 'workspace.not_found'));

    if (!policy.can(actor, 'employee_workspace:read')) {
      return deny();
    }

    const subjectRole = await directory.activeRoleOf(subjectUserId);

    // Unknown, or deactivated: an ex-employee's workspace is not readable.
    if (subjectRole === null) {
      return deny();
    }

    /**
     * The capability grants access to EMPLOYEE workspaces specifically. HR
     * reading an Admin's — or another HR's — workspace is not something §1.2
     * permits, and "HR can view employees" is easy to mis-implement as "HR can
     * view anyone" if this check is left out.
     */
    if (subjectRole !== 'EMPLOYEE') {
      return deny();
    }

    /**
     * Audit BEFORE the scope exists.
     *
     * If the write fails the whole authorization fails, and no data is read.
     * The alternative — return the scope and log the audit failure — allows
     * unrecorded elevated access, which defeats the point of having a trail.
     * Availability of the audit store is deliberately a hard dependency of
     * elevated reads.
     */
    try {
      await audit.recordElevatedAccess({
        actorUserId: actor.userId,
        subjectUserId,
        justification,
      });
    } catch (cause) {
      return err(
        new ForbiddenError(
          'Elevated access could not be recorded, so it was not granted.',
          'access.audit_unavailable',
          { cause: cause instanceof Error ? cause.message : String(cause) },
        ),
      );
    }

    return ok(new WorkspaceScope(subjectUserId, actor.userId, 'HR_ELEVATED'));
  }
}
