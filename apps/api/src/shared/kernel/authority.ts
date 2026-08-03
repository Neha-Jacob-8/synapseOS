/**
 * The authority model (IMPLEMENTATION_PLAN.md §1.2).
 *
 * Roles are NOT a rank. `Employee < HR < Admin` is the obvious modelling and it
 * is wrong here: it would silently grant Admin read access to every employee's
 * private notes. Authority is two orthogonal axes —
 *
 *   Administrative capability — what account operations may I perform?
 *   Workspace access          — whose personal data may I read?
 *
 * Admin has the most of the first and the least of the second. So capability is
 * an explicit set per role, and nothing in the system compares two roles with
 * `>` or orders them in an array.
 */

import type { UserId } from './identifiers';

export const ROLES = ['ADMIN', 'HR', 'EMPLOYEE'] as const;
export type Role = (typeof ROLES)[number];

export const isRole = (value: string): value is Role => (ROLES as readonly string[]).includes(value);

/**
 * Capabilities are named `resource:action`. Adding one is a deliberate act:
 * it must be granted to a role below, or it is held by nobody.
 */
export const CAPABILITIES = [
  /** Create, activate, and deactivate HR accounts. */
  'hr_account:manage',
  /** Organisation-wide settings. */
  'org_settings:manage',
  /** Create, activate, and deactivate employee accounts. */
  'employee_account:manage',
  /**
   * Issue a temporary password for an account the holder manages.
   *
   * Held by both ADMIN and HR — an Admin who can create HR accounts but cannot
   * reset a locked-out HR password has no recovery path short of the database.
   * WHOSE password is constrained separately, by `manageableRoles`.
   */
  'account_credential:reset',
  /**
   * The workspace-access axis: read another employee's workspace data.
   * Every grant of this capability is audited (see WorkspaceScope.authorize).
   */
  'employee_workspace:read',
  /** Review the elevated-access audit trail. */
  'audit_log:read',
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 * The grant table. This is the whole authority model — read it as the
 * executable version of the table in §1.2.
 *
 * Note what ADMIN does NOT have: `employee_workspace:read`. That absence is the
 * privacy property, and it is why the linear-ladder model was rejected.
 *
 * `audit_log:read` sits with ADMIN rather than HR on purpose: the point of the
 * trail is that someone other than the party being recorded reviews it.
 */
const ROLE_CAPABILITIES: Readonly<Record<Role, readonly Capability[]>> = Object.freeze({
  ADMIN: Object.freeze([
    'hr_account:manage',
    'account_credential:reset',
    'org_settings:manage',
    'audit_log:read',
  ] as const),
  HR: Object.freeze([
    'employee_account:manage',
    'account_credential:reset',
    'employee_workspace:read',
  ] as const),
  EMPLOYEE: Object.freeze([] as const),
});

/**
 * An authenticated caller. Deliberately tiny: a deactivated account never
 * produces one (the session is rejected first), so downstream code never has to
 * re-check status.
 */
export interface AuthenticatedActor {
  readonly userId: UserId;
  readonly role: Role;
}

/**
 * Capability lookup. Stateless and pure — it is a function of the grant table
 * above and nothing else, which is what makes the model auditable by reading
 * one file.
 */
export class AccessPolicy {
  can(actor: AuthenticatedActor, capability: Capability): boolean {
    return ROLE_CAPABILITIES[actor.role].includes(capability);
  }

  capabilitiesOf(role: Role): readonly Capability[] {
    return ROLE_CAPABILITIES[role];
  }

  /**
   * Which roles may an actor create or deactivate?
   *
   * Encoded here rather than in the use cases so that "HR cannot mint an Admin"
   * is stated once. An empty list means the actor manages no accounts at all.
   */
  manageableRoles(actor: AuthenticatedActor): readonly Role[] {
    const roles: Role[] = [];
    if (this.can(actor, 'hr_account:manage')) roles.push('HR');
    if (this.can(actor, 'employee_account:manage')) roles.push('EMPLOYEE');
    return roles;
  }
}
