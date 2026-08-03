import { beforeEach, describe, expect, it } from 'vitest';
import { AccessPolicy, CAPABILITIES, type AuthenticatedActor, type Role } from './authority';
import { UserId } from './identifiers';
import {
  AuditTrail,
  SubjectDirectory,
  WorkspaceScope,
  type AuditRecord,
  type ElevatedAccessRecord,
} from './workspace-scope';

/**
 * These are the tests the whole privacy model rests on. The negative cases
 * matter more than the positive one: a bug here does not throw or fail loudly,
 * it silently returns someone else's data.
 */

const ADMIN = UserId('11111111-1111-4111-8111-111111111111');
const HR = UserId('22222222-2222-4222-8222-222222222222');
const OTHER_HR = UserId('33333333-3333-4333-8333-333333333333');
const EMPLOYEE = UserId('44444444-4444-4444-8444-444444444444');
const OTHER_EMPLOYEE = UserId('55555555-5555-4555-8555-555555555555');
const DEACTIVATED = UserId('66666666-6666-4666-8666-666666666666');

const actor = (userId: UserId, role: Role): AuthenticatedActor => ({ userId, role });

class RecordingAuditTrail extends AuditTrail {
  readonly entries: ElevatedAccessRecord[] = [];
  readonly otherEntries: AuditRecord[] = [];
  shouldFail = false;

  async recordElevatedAccess(record: ElevatedAccessRecord): Promise<void> {
    if (this.shouldFail) {
      throw new Error('audit store unreachable');
    }
    this.entries.push(record);
  }

  async record(entry: AuditRecord): Promise<void> {
    this.otherEntries.push(entry);
  }
}

class StubDirectory extends SubjectDirectory {
  private readonly roles = new Map<UserId, Role>([
    [ADMIN, 'ADMIN'],
    [HR, 'HR'],
    [OTHER_HR, 'HR'],
    [EMPLOYEE, 'EMPLOYEE'],
    [OTHER_EMPLOYEE, 'EMPLOYEE'],
    // DEACTIVATED is deliberately absent — `activeRoleOf` returns null for
    // both "never existed" and "no longer active".
  ]);

  async activeRoleOf(userId: UserId): Promise<Role | null> {
    return this.roles.get(userId) ?? null;
  }
}

describe('AccessPolicy', () => {
  const policy = new AccessPolicy();

  it('does not grant Admin access to employee workspaces', () => {
    // The single most important assertion in this file. A linear role ladder
    // would make this pass by accident in the wrong direction.
    expect(policy.can(actor(ADMIN, 'ADMIN'), 'employee_workspace:read')).toBe(false);
    expect(policy.can(actor(HR, 'HR'), 'employee_workspace:read')).toBe(true);
  });

  it('does not grant HR any administrative capability over HR or org settings', () => {
    expect(policy.can(actor(HR, 'HR'), 'hr_account:manage')).toBe(false);
    expect(policy.can(actor(HR, 'HR'), 'org_settings:manage')).toBe(false);
  });

  it('lets both Admin and HR reset credentials, bounded by whom each manages', () => {
    // Without this, an Admin cannot recover a locked-out HR account through
    // the API at all — the only route left is the database.
    expect(policy.can(actor(ADMIN, 'ADMIN'), 'account_credential:reset')).toBe(true);
    expect(policy.can(actor(HR, 'HR'), 'account_credential:reset')).toBe(true);
    expect(policy.can(actor(EMPLOYEE, 'EMPLOYEE'), 'account_credential:reset')).toBe(false);
  });

  it('grants employees nothing', () => {
    const employee = actor(EMPLOYEE, 'EMPLOYEE');
    for (const capability of CAPABILITIES) {
      expect(policy.can(employee, capability), capability).toBe(false);
    }
  });

  it('lets the audit trail be reviewed by someone other than the party it records', () => {
    expect(policy.can(actor(ADMIN, 'ADMIN'), 'audit_log:read')).toBe(true);
    expect(policy.can(actor(HR, 'HR'), 'audit_log:read')).toBe(false);
  });

  it('keeps account creation within role: HR cannot mint an Admin or another HR', () => {
    expect(policy.manageableRoles(actor(ADMIN, 'ADMIN'))).toEqual(['HR']);
    expect(policy.manageableRoles(actor(HR, 'HR'))).toEqual(['EMPLOYEE']);
    expect(policy.manageableRoles(actor(EMPLOYEE, 'EMPLOYEE'))).toEqual([]);
  });

  it('exposes capabilities as a frozen set (no grant-by-mutation)', () => {
    const granted = policy.capabilitiesOf('EMPLOYEE') as string[];
    expect(() => granted.push('hr_account:manage')).toThrow();
    expect(policy.capabilitiesOf('EMPLOYEE')).toEqual([]);
  });
});

describe('WorkspaceScope.authorize', () => {
  const policy = new AccessPolicy();
  let audit: RecordingAuditTrail;
  let directory: StubDirectory;

  beforeEach(() => {
    audit = new RecordingAuditTrail();
    directory = new StubDirectory();
  });

  const authorize = (from: AuthenticatedActor, subjectUserId: UserId, justification?: string) =>
    WorkspaceScope.authorize({
      actor: from,
      subjectUserId,
      policy,
      directory,
      audit,
      ...(justification === undefined ? {} : { justification }),
    });

  describe('reading your own workspace', () => {
    it.each<[string, Role, UserId]>([
      ['employee', 'EMPLOYEE', EMPLOYEE],
      ['HR', 'HR', HR],
      ['admin', 'ADMIN', ADMIN],
    ])('grants SELF to a %s without an audit entry', async (_label, role, userId) => {
      const result = await authorize(actor(userId, role), userId);

      expect(result.isOk()).toBe(true);
      const scope = result.unwrap();
      expect(scope.grantReason).toBe('SELF');
      expect(scope.isSelf).toBe(true);
      expect(scope.subjectUserId).toBe(userId);
      expect(scope.actorUserId).toBe(userId);

      // Auditing every self-read would bury the grants that actually matter.
      expect(audit.entries).toEqual([]);
    });
  });

  describe('HR elevated access', () => {
    it('grants access to an employee and writes exactly one audit entry', async () => {
      const result = await authorize(actor(HR, 'HR'), EMPLOYEE, 'Reviewing Q3 handover');

      expect(result.isOk()).toBe(true);
      const scope = result.unwrap();
      expect(scope.grantReason).toBe('HR_ELEVATED');
      expect(scope.isSelf).toBe(false);
      expect(scope.subjectUserId).toBe(EMPLOYEE);
      expect(scope.actorUserId).toBe(HR);

      expect(audit.entries).toEqual([
        { actorUserId: HR, subjectUserId: EMPLOYEE, justification: 'Reviewing Q3 handover' },
      ]);
    });

    it('denies — and grants nothing — when the audit entry cannot be written', async () => {
      audit.shouldFail = true;

      const result = await authorize(actor(HR, 'HR'), EMPLOYEE);

      expect(result.isErr()).toBe(true);
      expect(audit.entries).toEqual([]);
      // Availability of the audit store is a hard dependency of elevated reads:
      // the alternative is unrecorded access to someone else's workspace.
      expect(result.unwrapErr().code).toBe('access.audit_unavailable');
    });

    it.each<[string, UserId]>([
      ['an admin', ADMIN],
      ['another HR user', OTHER_HR],
    ])('refuses %s — the capability covers employee workspaces only', async (_label, subject) => {
      const result = await authorize(actor(HR, 'HR'), subject);

      expect(result.isErr()).toBe(true);
      expect(audit.entries).toEqual([]);
    });

    it('refuses a deactivated or unknown subject', async () => {
      const result = await authorize(actor(HR, 'HR'), DEACTIVATED);

      expect(result.isErr()).toBe(true);
      expect(audit.entries).toEqual([]);
    });
  });

  describe('denials', () => {
    it('refuses an Admin reading an employee workspace', async () => {
      const result = await authorize(actor(ADMIN, 'ADMIN'), EMPLOYEE);

      expect(result.isErr()).toBe(true);
      expect(audit.entries).toEqual([]);
    });

    it('refuses an employee reading a colleague', async () => {
      const result = await authorize(actor(EMPLOYEE, 'EMPLOYEE'), OTHER_EMPLOYEE);

      expect(result.isErr()).toBe(true);
      expect(audit.entries).toEqual([]);
    });

    it('reports every denial identically, so responses are not a directory oracle', async () => {
      const [offLimits, absent] = await Promise.all([
        authorize(actor(EMPLOYEE, 'EMPLOYEE'), OTHER_EMPLOYEE),
        authorize(actor(EMPLOYEE, 'EMPLOYEE'), DEACTIVATED),
      ]);

      // Identical kind AND code: a caller must not be able to distinguish
      // "this person exists but you may not read them" from "no such person".
      expect(offLimits.unwrapErr().kind).toBe('NOT_FOUND');
      expect(offLimits.unwrapErr().code).toBe(absent.unwrapErr().code);
      expect(offLimits.unwrapErr().message).toBe(absent.unwrapErr().message);
    });
  });

  it('produces a scope that cannot be widened after the fact', async () => {
    const scope = (await authorize(actor(EMPLOYEE, 'EMPLOYEE'), EMPLOYEE)).unwrap();

    expect(Object.isFrozen(scope)).toBe(true);
    expect(() => {
      (scope as { subjectUserId: UserId }).subjectUserId = OTHER_EMPLOYEE;
    }).toThrow();
    expect(scope.subjectUserId).toBe(EMPLOYEE);

    // There is no escape hatch on the type either — these must not exist.
    expect('withSubject' in scope).toBe(false);
    expect('elevate' in scope).toBe(false);
  });
});
