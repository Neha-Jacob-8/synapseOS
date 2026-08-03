import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestHarness, readRefreshCookie, refreshCookieHeader } from './harness';
import { WorkspaceProbeController } from './workspace-probe.controller';

/**
 * Phase 1 exit criteria (IMPLEMENTATION_PLAN.md).
 *
 * "Every role transition is covered by an integration test, including the
 * negative cases: Admin cannot read an employee workspace; HR access to an
 * employee workspace writes exactly one audit entry; a deactivated user's
 * existing refresh token is rejected."
 *
 * These run against a real Postgres and a real Redis, through the real guard
 * chain. That matters: most of what is being checked here is a property of the
 * pipeline — the global guards, the revocation store, the audit write — and a
 * test with those mocked would pass on a system that is wide open.
 */

const ADMIN_EMAIL = 'admin@synapseos.test';
// Avoids the words on `PasswordPolicy.OBVIOUS` — "passphrase" is one of them,
// and a seed password that fails the strength policy makes the change-password
// tests assert on the wrong rejection.
const ADMIN_PASSWORD = 'bootstrap-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';

const API = '/api/v1';

interface Session {
  accessToken: string;
  refreshToken: string;
  mustChangePassword: boolean;
  userId: string;
}

describe('Phase 1 — Identity & Access', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await TestHarness.start([WorkspaceProbeController]);
  });

  afterAll(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    await harness.reset();
    await seedAdmin();
  });

  // ── helpers ────────────────────────────────────────────────────────────

  /** The bootstrap Admin, seeded exactly as `prisma/seed.ts` does it. */
  const seedAdmin = async (): Promise<string> => {
    const identity = await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Administrator',
        role: 'ADMIN',
        status: 'ACTIVE',
        passwordCredential: {
          create: {
            hash: await hash(ADMIN_PASSWORD, {
              algorithm: Algorithm.Argon2id,
              memoryCost: 19_456,
              timeCost: 2,
              parallelism: 1,
            }),
            mustChangePassword: false,
          },
        },
      },
    });
    return identity.id;
  };

  const login = async (email: string, password: string): Promise<Session> => {
    const response = await harness.http.post(`${API}/auth/login`).send({ email, password });
    expect(response.status, `login failed for ${email}: ${JSON.stringify(response.body)}`).toBe(200);

    const refreshToken = readRefreshCookie(response.headers as Record<string, unknown>);
    expect(refreshToken).not.toBeNull();

    return {
      accessToken: response.body.accessToken,
      refreshToken: refreshToken as string,
      mustChangePassword: response.body.mustChangePassword,
      userId: response.body.user.id,
    };
  };

  const createAccount = async (
    session: Session,
    account: { email: string; displayName: string; role: 'HR' | 'EMPLOYEE' },
  ): Promise<{ userId: string; temporaryPassword: string }> => {
    const response = await harness.http
      .post(`${API}/accounts`)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send(account);

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return response.body;
  };

  /** Provision an account and complete its forced password rotation. */
  const onboard = async (
    creator: Session,
    account: { email: string; displayName: string; role: 'HR' | 'EMPLOYEE' },
  ): Promise<Session> => {
    const { temporaryPassword } = await createAccount(creator, account);
    const first = await login(account.email, temporaryPassword);
    expect(first.mustChangePassword).toBe(true);

    const changed = await harness.http
      .post(`${API}/auth/password`)
      .set('Authorization', `Bearer ${first.accessToken}`)
      .send({ currentPassword: temporaryPassword, newPassword: STRONG_PASSWORD });

    expect(changed.status, JSON.stringify(changed.body)).toBe(200);

    return {
      accessToken: changed.body.accessToken,
      refreshToken: readRefreshCookie(changed.headers as Record<string, unknown>) as string,
      mustChangePassword: false,
      userId: changed.body.user.id,
    };
  };

  const probeWorkspace = (session: Session, subjectUserId?: string, justification?: string) => {
    const query = new URLSearchParams();
    if (subjectUserId !== undefined) query.set('subjectUserId', subjectUserId);
    if (justification !== undefined) query.set('justification', justification);
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`;

    return harness.http
      .get(`${API}/workspace-probe${suffix}`)
      .set('Authorization', `Bearer ${session.accessToken}`);
  };

  const auditEntries = () =>
    harness.prisma.auditEntry.findMany({ orderBy: { occurredAt: 'asc' } });

  /**
   * Elevated-access entries only. Account lifecycle actions land in the same
   * table, so asserting on the whole table would make these tests fail
   * whenever an unrelated account is provisioned during setup — and pass for
   * the wrong reason if a lifecycle entry happened to be there.
   */
  const elevatedAccessEntries = () =>
    harness.prisma.auditEntry.findMany({
      where: { action: 'WORKSPACE_ELEVATED_ACCESS' },
      orderBy: { occurredAt: 'asc' },
    });

  // ── account lifecycle ──────────────────────────────────────────────────

  describe('account lifecycle', () => {
    it('Admin creates HR, HR creates employees', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      const employee = await createAccount(hr, {
        email: 'employee@synapseos.test',
        displayName: 'Priya Raman',
        role: 'EMPLOYEE',
      });

      expect(employee.temporaryPassword).toBeTypeOf('string');
      expect(employee.temporaryPassword.length).toBeGreaterThan(12);
    });

    it('refuses to let Admin create employees, or HR create HR', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      // Admin holds `hr_account:manage` and nothing over employees. This is the
      // two-axis model doing its job — a role ladder would allow both.
      const adminCreatingEmployee = await harness.http
        .post(`${API}/accounts`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ email: 'x@synapseos.test', displayName: 'X', role: 'EMPLOYEE' });
      expect(adminCreatingEmployee.status).toBe(403);

      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      const hrCreatingHr = await harness.http
        .post(`${API}/accounts`)
        .set('Authorization', `Bearer ${hr.accessToken}`)
        .send({ email: 'hr2@synapseos.test', displayName: 'Second HR', role: 'HR' });
      expect(hrCreatingHr.status).toBe(403);
    });

    it('offers no route to create an Admin', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const response = await harness.http
        .post(`${API}/accounts`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ email: 'admin2@synapseos.test', displayName: 'Second Admin', role: 'ADMIN' });

      // Rejected by validation, before any policy check: ADMIN is not in the
      // DTO's enum, so the capability never even gets consulted.
      expect(response.status).toBe(400);
    });

    it('rejects an employee attempting any account management', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });
      const employee = await onboard(hr, {
        email: 'employee@synapseos.test',
        displayName: 'Priya Raman',
        role: 'EMPLOYEE',
      });

      const created = await harness.http
        .post(`${API}/accounts`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ email: 'x@synapseos.test', displayName: 'X', role: 'EMPLOYEE' });
      expect(created.status).toBe(403);

      const listed = await harness.http
        .get(`${API}/accounts`)
        .set('Authorization', `Bearer ${employee.accessToken}`);
      // An employee manages nobody, so the list is empty rather than forbidden.
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual([]);
    });

    it('rejects a duplicate email regardless of case', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      await createAccount(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      const duplicate = await harness.http
        .post(`${API}/accounts`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ email: 'HR@SynapseOS.test', displayName: 'Impostor', role: 'HR' });

      expect(duplicate.status).toBe(409);
      expect(duplicate.body.code).toBe('identity.email_taken');
    });

    it('lists only the accounts the caller manages', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });
      await createAccount(hr, {
        email: 'employee@synapseos.test',
        displayName: 'Priya Raman',
        role: 'EMPLOYEE',
      });

      const adminView = await harness.http
        .get(`${API}/accounts`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminView.body.map((a: { role: string }) => a.role)).toEqual(['HR']);

      const hrView = await harness.http
        .get(`${API}/accounts`)
        .set('Authorization', `Bearer ${hr.accessToken}`);
      expect(hrView.body.map((a: { role: string }) => a.role)).toEqual(['EMPLOYEE']);
    });

    it('refuses to let an account deactivate itself', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const response = await harness.http
        .post(`${API}/accounts/${admin.userId}/deactivate`)
        .set('Authorization', `Bearer ${admin.accessToken}`);

      // The only Admin locking themselves out is recoverable from the database
      // and nowhere else.
      expect(response.status).toBe(412);
      expect(response.body.code).toBe('identity.self_lifecycle_change');
    });
  });

  // ── forced password rotation ───────────────────────────────────────────

  describe('forced password rotation', () => {
    it('blocks every endpoint except password change and logout', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const { temporaryPassword } = await createAccount(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      const pending = await login('hr@synapseos.test', temporaryPassword);
      expect(pending.mustChangePassword).toBe(true);

      const blocked = await harness.http
        .get(`${API}/accounts`)
        .set('Authorization', `Bearer ${pending.accessToken}`);
      expect(blocked.status).toBe(412);
      expect(blocked.body.code).toBe('auth.password_change_required');

      const changed = await harness.http
        .post(`${API}/auth/password`)
        .set('Authorization', `Bearer ${pending.accessToken}`)
        .send({ currentPassword: temporaryPassword, newPassword: STRONG_PASSWORD });
      expect(changed.status).toBe(200);
      expect(changed.body.mustChangePassword).toBe(false);
      // Completing the rotation is what activates a provisioned account.
      expect(changed.body.user.status).toBe('ACTIVE');

      const allowed = await harness.http
        .get(`${API}/accounts`)
        .set('Authorization', `Bearer ${changed.body.accessToken}`);
      expect(allowed.status).toBe(200);
    });

    it('requires the current password even when the change is forced', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const { temporaryPassword } = await createAccount(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });
      const pending = await login('hr@synapseos.test', temporaryPassword);

      const response = await harness.http
        .post(`${API}/auth/password`)
        .set('Authorization', `Bearer ${pending.accessToken}`)
        .send({ currentPassword: 'not-the-temporary-one', newPassword: STRONG_PASSWORD });

      expect(response.status).toBe(401);
    });

    it('rejects a new password that fails the strength policy', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const response = await harness.http
        .post(`${API}/auth/password`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ currentPassword: ADMIN_PASSWORD, newPassword: 'password12345' });

      expect(response.status).toBe(400);
    });

    it('rejects reusing the current password', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const response = await harness.http
        .post(`${API}/auth/password`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({ currentPassword: ADMIN_PASSWORD, newPassword: ADMIN_PASSWORD });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('identity.password_unchanged');
    });
  });

  // ── workspace access ───────────────────────────────────────────────────

  describe('workspace access', () => {
    let admin: Session;
    let hr: Session;
    let employee: Session;
    let otherEmployee: Session;

    beforeEach(async () => {
      admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });
      employee = await onboard(hr, {
        email: 'employee@synapseos.test',
        displayName: 'Priya Raman',
        role: 'EMPLOYEE',
      });
      otherEmployee = await onboard(hr, {
        email: 'other@synapseos.test',
        displayName: 'Sam Okafor',
        role: 'EMPLOYEE',
      });

    });

    it('grants SELF scope with no audit entry', async () => {
      const response = await probeWorkspace(employee);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        subjectUserId: employee.userId,
        actorUserId: employee.userId,
        grantReason: 'SELF',
      });
      expect(await elevatedAccessEntries()).toEqual([]);
    });

    it('refuses an Admin reading an employee workspace, and records nothing', async () => {
      // The headline negative case. Admin holds every administrative
      // capability and none of the workspace-access one.
      const response = await probeWorkspace(admin, employee.userId);

      expect(response.status).toBe(404);
      expect(await elevatedAccessEntries()).toEqual([]);
    });

    it('grants HR elevated access and writes exactly one audit entry', async () => {
      const response = await probeWorkspace(hr, employee.userId, 'Reviewing Q3 handover');

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        subjectUserId: employee.userId,
        actorUserId: hr.userId,
        grantReason: 'HR_ELEVATED',
      });

      const entries = await elevatedAccessEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        action: 'WORKSPACE_ELEVATED_ACCESS',
        actorUserId: hr.userId,
        subjectUserId: employee.userId,
        justification: 'Reviewing Q3 handover',
      });
      // Ties the entry back to its log lines.
      expect(entries[0]?.correlationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
    });

    it('writes one entry per elevated read, not one per session', async () => {
      await probeWorkspace(hr, employee.userId, 'first look');
      await probeWorkspace(hr, employee.userId, 'second look');

      expect(await elevatedAccessEntries()).toHaveLength(2);
    });

    it('refuses HR reading another HR user, and records nothing', async () => {
      const secondHr = await onboard(admin, {
        email: 'hr2@synapseos.test',
        displayName: 'Other HR',
        role: 'HR',
      });

      const response = await probeWorkspace(hr, secondHr.userId);

      expect(response.status).toBe(404);
      expect(await elevatedAccessEntries()).toEqual([]);
    });

    it('refuses an employee reading a colleague', async () => {
      const response = await probeWorkspace(employee, otherEmployee.userId);

      expect(response.status).toBe(404);
      expect(await elevatedAccessEntries()).toEqual([]);
    });

    it('answers identically for an off-limits subject and one that does not exist', async () => {
      const offLimits = await probeWorkspace(employee, otherEmployee.userId);
      const absent = await probeWorkspace(employee, '00000000-0000-4000-8000-000000000000');

      // Otherwise any employee can enumerate the org by watching status codes.
      expect(offLimits.status).toBe(absent.status);
      expect(offLimits.body.code).toBe(absent.body.code);
      expect(offLimits.body.detail).toBe(absent.body.detail);
    });

    it('refuses to read a deactivated employee, even for HR', async () => {
      await harness.http
        .post(`${API}/accounts/${employee.userId}/deactivate`)
        .set('Authorization', `Bearer ${hr.accessToken}`)
        .expect(204);

      const response = await probeWorkspace(hr, employee.userId);
      expect(response.status).toBe(404);
    });

    it('only exposes the audit trail to Admin', async () => {
      await probeWorkspace(hr, employee.userId, 'for the record');

      const hrView = await harness.http
        .get(`${API}/audit`)
        .set('Authorization', `Bearer ${hr.accessToken}`);
      // The party being recorded is not the party who reviews the record.
      expect(hrView.status).toBe(403);

      const adminView = await harness.http
        .get(`${API}/audit`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(adminView.status).toBe(200);

      // Newest first, and account lifecycle entries share the table — so the
      // elevated read is the head of the list, not the whole of it.
      expect(adminView.body[0]).toMatchObject({
        action: 'WORKSPACE_ELEVATED_ACCESS',
        actorDisplayName: 'Hema Rao',
        subjectDisplayName: 'Priya Raman',
        justification: 'for the record',
      });
      expect(
        adminView.body.filter(
          (e: { action: string }) => e.action === 'WORKSPACE_ELEVATED_ACCESS',
        ),
      ).toHaveLength(1);
    });
  });

  // ── sessions ───────────────────────────────────────────────────────────

  describe('sessions', () => {
    it('rotates the refresh token and rejects the one it replaced', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const first = await harness.http
        .post(`${API}/auth/refresh`)
        .set('Cookie', refreshCookieHeader(admin.refreshToken));
      expect(first.status).toBe(200);

      const rotated = readRefreshCookie(first.headers as Record<string, unknown>);
      expect(rotated).not.toBe(admin.refreshToken);

      // Replaying the original: an honest client never does this, so it is
      // treated as evidence the token leaked.
      const replay = await harness.http
        .post(`${API}/auth/refresh`)
        .set('Cookie', refreshCookieHeader(admin.refreshToken));
      expect(replay.status).toBe(401);

      // ...and the successor dies with it, because the attacker may hold it.
      const successor = await harness.http
        .post(`${API}/auth/refresh`)
        .set('Cookie', refreshCookieHeader(rotated as string));
      expect(successor.status).toBe(401);

      const reuse = (await auditEntries()).filter((e) => e.action === 'SESSION_REUSE_DETECTED');
      expect(reuse).toHaveLength(1);
    });

    it("rejects a deactivated user's existing refresh token", async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      // The token was valid a moment ago and the cookie is still in the browser.
      await harness.http
        .post(`${API}/accounts/${hr.userId}/deactivate`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(204);

      const refreshed = await harness.http
        .post(`${API}/auth/refresh`)
        .set('Cookie', refreshCookieHeader(hr.refreshToken));
      expect(refreshed.status).toBe(401);
    });

    it("rejects a deactivated user's already-issued access token immediately", async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      expect(
        (await harness.http.get(`${API}/auth/me`).set('Authorization', `Bearer ${hr.accessToken}`))
          .status,
      ).toBe(200);

      await harness.http
        .post(`${API}/accounts/${hr.userId}/deactivate`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(204);

      // Without the denylist this would keep working until the token expired —
      // the whole point of having one.
      const after = await harness.http
        .get(`${API}/auth/me`)
        .set('Authorization', `Bearer ${hr.accessToken}`);
      expect(after.status).toBe(401);
    });

    it('rejects a deactivated account at login even with the right password', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      await harness.http
        .post(`${API}/accounts/${hr.userId}/deactivate`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .expect(204);

      const response = await harness.http
        .post(`${API}/auth/login`)
        .send({ email: 'hr@synapseos.test', password: STRONG_PASSWORD });

      expect(response.status).toBe(401);
      // Same code as a wrong password: the response must not confirm that the
      // address belongs to a real, merely-disabled account.
      expect(response.body.code).toBe('auth.invalid_credentials');
    });

    it('ends the access token on logout', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      await harness.http
        .post(`${API}/auth/logout`)
        .set('Authorization', `Bearer ${admin.accessToken}`)
        .send({})
        .expect(204);

      const after = await harness.http
        .get(`${API}/auth/me`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(after.status).toBe(401);

      const refreshed = await harness.http
        .post(`${API}/auth/refresh`)
        .set('Cookie', refreshCookieHeader(admin.refreshToken));
      expect(refreshed.status).toBe(401);
    });

    it('signs other devices out on a password change but keeps this one', async () => {
      const first = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const second = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

      const changed = await harness.http
        .post(`${API}/auth/password`)
        .set('Authorization', `Bearer ${second.accessToken}`)
        .send({ currentPassword: ADMIN_PASSWORD, newPassword: STRONG_PASSWORD });
      expect(changed.status).toBe(200);

      // The other device is out — that is what a password change is for.
      const other = await harness.http
        .get(`${API}/auth/me`)
        .set('Authorization', `Bearer ${first.accessToken}`);
      expect(other.status).toBe(401);

      /**
       * ...and the token minted BY the change still works. This is the
       * millisecond-precision `issuedAt` watermark doing its job: a plain
       * "revoke this user" flag would log the caller out of the operation they
       * just performed.
       */
      const here = await harness.http
        .get(`${API}/auth/me`)
        .set('Authorization', `Bearer ${changed.body.accessToken}`);
      expect(here.status).toBe(200);
    });

    it('ends every session when a credential is reset', async () => {
      const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
      const hr = await onboard(admin, {
        email: 'hr@synapseos.test',
        displayName: 'Hema Rao',
        role: 'HR',
      });

      const reset = await harness.http
        .post(`${API}/accounts/${hr.userId}/credential-reset`)
        .set('Authorization', `Bearer ${admin.accessToken}`);
      expect(reset.status).toBe(200);

      // A reset happens when an account may be compromised; leaving the live
      // session up would eject the legitimate user and not the attacker.
      const after = await harness.http
        .get(`${API}/auth/me`)
        .set('Authorization', `Bearer ${hr.accessToken}`);
      expect(after.status).toBe(401);

      const relogin = await login('hr@synapseos.test', reset.body.temporaryPassword);
      expect(relogin.mustChangePassword).toBe(true);
    });

    it('rejects a forged or malformed bearer token', async () => {
      const responses = await Promise.all([
        harness.http.get(`${API}/auth/me`),
        harness.http.get(`${API}/auth/me`).set('Authorization', 'Bearer not-a-jwt'),
        harness.http.get(`${API}/auth/me`).set('Authorization', 'Basic abc'),
      ]);

      for (const response of responses) {
        expect(response.status).toBe(401);
      }
    });

    it('leaves health probes open', async () => {
      await harness.http.get('/health').expect(200);
    });
  });

  // ── capabilities surfaced to the client ────────────────────────────────

  it('reports capabilities explicitly so the frontend never infers them', async () => {
    const admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);

    const me = await harness.http
      .get(`${API}/auth/me`)
      .set('Authorization', `Bearer ${admin.accessToken}`);

    expect(me.status).toBe(200);
    expect(me.body.capabilities).toContain('hr_account:manage');
    // The absence that defines the model: Admin cannot read employee data.
    expect(me.body.capabilities).not.toContain('employee_workspace:read');
  });
});
