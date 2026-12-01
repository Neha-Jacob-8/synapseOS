import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RATE_LIMITS } from '../../src/shared/rate-limit/rate-limit';
import { TestHarness } from './harness';

/**
 * Phase 10 — headers and request budgets, through the real app setup.
 */

const API = '/api/v1';
const EMAIL = 'hardening@synapseos.test';
const PASSWORD = 'hardening-launch-code';

describe('Phase 10 — hardening', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await TestHarness.start();
  });

  afterAll(async () => {
    await harness?.stop();
  });

  beforeEach(async () => {
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: EMAIL,
        displayName: 'Hardening',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        passwordCredential: {
          create: {
            hash: await hash(PASSWORD, { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 }),
            mustChangePassword: false,
          },
        },
      },
    });
  });

  it('sends security headers on every response, and never lets one be cached', async () => {
    const response = await harness.http.get(`${API}/tasks`);
    expect(response.headers).toMatchObject({
      'x-content-type-options': 'nosniff',
      'strict-transport-security': 'max-age=31536000; includeSubDomains',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'SAMEORIGIN',
      'cache-control': 'no-store',
    });
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('slows password guessing against one account, then says when to retry', async () => {
    const attempt = () => harness.http.post(`${API}/auth/login`).send({ email: EMAIL, password: 'wrong-password-guess' });

    for (let index = 0; index < RATE_LIMITS.login.limit; index += 1) {
      expect((await attempt()).status).toBe(401);
    }
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.body.code).toBe('rate_limited.login');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // The budget is per account: another email from the same address is unaffected.
    const other = await harness.http.post(`${API}/auth/login`).send({ email: 'someone-else@synapseos.test', password: 'x' });
    expect(other.status).toBe(401);
  });

  it('caps model-backed routes per user, separately from ordinary traffic', async () => {
    const login = await harness.http.post(`${API}/auth/login`).send({ email: EMAIL, password: PASSWORD });
    const auth = { Authorization: `Bearer ${login.body.accessToken}` };

    const statuses: number[] = [];
    for (let index = 0; index <= RATE_LIMITS.model.limit; index += 1) {
      statuses.push((await harness.http.get(`${API}/dashboard/recommendations`).set(auth)).status);
    }
    expect(statuses.slice(0, RATE_LIMITS.model.limit).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);

    // Ordinary routes are still within budget.
    expect((await harness.http.get(`${API}/dashboard`).set(auth)).status).toBe(200);
  });
});
