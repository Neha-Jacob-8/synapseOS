import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestHarness, readRefreshCookie, refreshCookieHeader } from '../integration/harness';
import { SpecValidator } from './spec-validator';

/**
 * The contract test (IMPLEMENTATION_PLAN.md, Phase 2).
 *
 * The frontend is built outside this repository from `openapi.json`, so we lose
 * the compile-time breakage detection an in-repo client would have given us.
 * This is what replaces it: a scripted client that walks the whole auth
 * lifecycle and checks every response against the PUBLISHED contract.
 *
 * Why this is not redundant with the integration suite: those tests assert on
 * the implementation. This one asserts the spec tells the truth about the
 * implementation. Both passed, once, while the spec advertised `/accounts` and
 * the server served `/api/v1/accounts` — a generated client that 404s on every
 * call, from a spec that reviews cleanly.
 */

const ADMIN_EMAIL = 'contract-admin@synapseos.test';
const ADMIN_PASSWORD = 'contract-admin-launch-code';
const NEW_PASSWORD = 'correct-horse-battery-staple';

describe('OpenAPI contract', () => {
  let harness: TestHarness;
  let spec: SpecValidator;

  beforeAll(async () => {
    harness = await TestHarness.start();
    spec = SpecValidator.load();
  });

  afterAll(async () => {
    await harness.stop();
  });

  beforeEach(async () => {
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Contract Admin',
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
  });

  /**
   * Catches the whole class of bug where the spec describes routes the server
   * does not serve — a missing global prefix, a changed version segment, a
   * renamed controller path. Each of those produces a client that 404s
   * everywhere while every test in the repo still passes.
   */
  it('serves every route it advertises', async () => {
    const missing: string[] = [];

    for (const operation of spec.operations()) {
      const [method, route] = operation.split(' ') as [string, string];
      // Substitute a well-formed value for path parameters; we only care that
      // the route resolves, not that the resource exists.
      const url = route.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000');

      const response = await harness.http[
        method.toLowerCase() as 'get' | 'post'
      ](url).send();

      if (response.status === 404) missing.push(`${operation} → 404`);
    }

    expect(missing, 'Routes in openapi.json that the server does not serve').toEqual([]);
  });

  it('rejects anonymous calls to every operation the spec marks as secured', async () => {
    const leaks: string[] = [];

    for (const operation of spec.operations()) {
      const [method, route] = operation.split(' ') as [string, string];
      if (!spec.requiresAuth(method, route)) continue;

      const url = route.replace(/\{[^}]+\}/g, '00000000-0000-4000-8000-000000000000');
      const response = await harness.http[
        method.toLowerCase() as 'get' | 'post'
      ](url).send();

      // A secured operation must never succeed unauthenticated. Anything other
      // than 401 means the spec promises protection the server does not apply.
      if (response.status !== 401) leaks.push(`${operation} → ${response.status}`);
    }

    expect(leaks, 'Operations documented as secured that did not return 401').toEqual([]);
  });

  it('completes the full auth lifecycle with every response matching the spec', async () => {
    // 1. login
    const login = await harness.http
      .post('/api/v1/auth/login')
      .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

    expect(login.status).toBe(200);
    spec.assertResponse('post', '/api/v1/auth/login', 200, login.body);

    const refreshToken = readRefreshCookie(login.headers as Record<string, unknown>);
    expect(refreshToken, 'login must set the refresh cookie').not.toBeNull();

    // 2. authenticated read
    const me = await harness.http
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(me.status).toBe(200);
    spec.assertResponse('get', '/api/v1/auth/me', 200, me.body);

    // 3. provision an account — the temporary password is returned once
    const created = await harness.http
      .post('/api/v1/accounts')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({ email: 'contract-hr@synapseos.test', displayName: 'Contract HR', role: 'HR' });

    expect(created.status).toBe(201);
    spec.assertResponse('post', '/api/v1/accounts', 201, created.body);

    // 4. list
    const list = await harness.http
      .get('/api/v1/accounts')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(list.status).toBe(200);
    spec.assertResponse('get', '/api/v1/accounts', 200, list.body);

    // 5. refresh — rotates the cookie
    const refreshed = await harness.http
      .post('/api/v1/auth/refresh')
      .set('Cookie', refreshCookieHeader(refreshToken as string));

    expect(refreshed.status).toBe(200);
    spec.assertResponse('post', '/api/v1/auth/refresh', 200, refreshed.body);

    const rotated = readRefreshCookie(refreshed.headers as Record<string, unknown>);
    expect(rotated, 'refresh must issue a NEW cookie').not.toBe(refreshToken);

    // 6. forced-rotation flow, from the new account's side
    const hrLogin = await harness.http
      .post('/api/v1/auth/login')
      .send({ email: 'contract-hr@synapseos.test', password: created.body.temporaryPassword });

    expect(hrLogin.status).toBe(200);
    expect(hrLogin.body.mustChangePassword).toBe(true);

    const blocked = await harness.http
      .get('/api/v1/accounts')
      .set('Authorization', `Bearer ${hrLogin.body.accessToken}`);

    // The documented signal a client branches on to route to the change screen.
    expect(blocked.status).toBe(412);
    expect(blocked.body.code).toBe('auth.password_change_required');

    const changed = await harness.http
      .post('/api/v1/auth/password')
      .set('Authorization', `Bearer ${hrLogin.body.accessToken}`)
      .send({
        currentPassword: created.body.temporaryPassword,
        newPassword: NEW_PASSWORD,
      });

    expect(changed.status).toBe(200);
    spec.assertResponse('post', '/api/v1/auth/password', 200, changed.body);
    expect(changed.body.mustChangePassword).toBe(false);

    // 7. audit
    const audit = await harness.http
      .get('/api/v1/audit')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(audit.status).toBe(200);
    spec.assertResponse('get', '/api/v1/audit', 200, audit.body);

    // 8. logout
    const loggedOut = await harness.http
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .set('Cookie', refreshCookieHeader(rotated as string))
      .send({});

    expect(loggedOut.status).toBe(204);

    const afterLogout = await harness.http
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`);

    expect(afterLogout.status).toBe(401);
  });

  it('returns the documented problem+json envelope on failure', async () => {
    const response = await harness.http
      .post('/api/v1/auth/login')
      .send({ email: ADMIN_EMAIL, password: 'wrong-password-entirely' });

    expect(response.status).toBe(401);
    // Clients branch on `code`, not the status, so every field the integration
    // guide promises has to actually be present.
    for (const field of ['type', 'title', 'status', 'detail', 'code', 'instance', 'requestId']) {
      expect(response.body, `problem+json is missing "${field}"`).toHaveProperty(field);
    }
    expect(response.body.code).toBe('auth.invalid_credentials');
  });

  /**
   * The frontend is always a different origin (§2.5), so these headers are as
   * load-bearing as any response body. Getting them wrong produces a client
   * where login appears to work and every subsequent call fails, with the real
   * cause visible only in the browser console.
   */
  describe('cross-origin contract', () => {
    const ORIGIN = 'http://localhost:5173';

    it('answers preflight with credentials allowed and an exact origin', async () => {
      const response = await harness.http
        .options('/api/v1/auth/login')
        .set('Origin', ORIGIN)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');

      expect(response.status).toBeLessThan(300);
      // Never `*`: a wildcard is invalid alongside credentials, and the browser
      // would drop the response rather than report a useful error.
      expect(response.headers['access-control-allow-origin']).toBe(ORIGIN);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
    });

    it('scopes the refresh cookie to the auth routes and hides it from scripts', async () => {
      const login = await harness.http
        .post('/api/v1/auth/login')
        .set('Origin', ORIGIN)
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

      const raw = login.headers['set-cookie'] as unknown as string[];
      const cookie = raw.find((entry) => entry.startsWith('synapseos_refresh='));

      expect(cookie).toBeDefined();
      // httpOnly is the reason an XSS bug cannot exfiltrate the refresh token.
      expect(cookie).toMatch(/HttpOnly/i);
      // Scoped, so it does not ride along with every request to the API.
      expect(cookie).toMatch(/Path=\/api\/v1\/auth/i);
    });

    it('never caches an authenticated response', async () => {
      const login = await harness.http
        .post('/api/v1/auth/login')
        .send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });

      const accounts = await harness.http
        .get('/api/v1/accounts')
        .set('Authorization', `Bearer ${login.body.accessToken}`);

      // Without this an employee list can persist in the browser's disk cache
      // past logout — and a revalidated 304 breaks clients that branch on
      // `response.ok`.
      expect(accounts.headers['cache-control']).toBe('no-store');
      expect(accounts.headers['etag']).toBeUndefined();
    });
  });
});
