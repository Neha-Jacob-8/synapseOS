import { type INestApplication, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../../src/app.module';
import { configureApp } from '../../src/app.setup';
import { PrismaService } from '../../src/shared/persistence/prisma.service';
import { REFRESH_COOKIE } from '../../src/modules/identity/interface/http/refresh-cookie';

/**
 * A real application, wired by the same `configureApp` main.ts uses.
 *
 * Reusing that function rather than re-listing the pipeline is the point: most
 * of what these tests verify lives IN the pipeline — the global guards, the
 * validation pipe, the problem-details filter. A harness that assembled its own
 * approximation would prove the use cases work while the endpoints stayed wide
 * open.
 */
export class TestHarness {
  private constructor(
    readonly app: INestApplication,
    readonly prisma: PrismaService,
    private readonly redis: Redis,
  ) {}

  /**
   * `extraControllers` mount inside the real application, behind the real
   * global guards. Phase 1 ships no endpoint that reads workspace content —
   * tasks arrive in Phase 3 — so the only way to prove the scope guard works
   * end to end today is to give it something to guard. A probe controller in
   * `test/` does that without adding a route to the product.
   */
  static async start(extraControllers: Type<unknown>[] = []): Promise<TestHarness> {
    const databaseUrl = process.env['TEST_DATABASE_URL'] ?? process.env['DATABASE_URL'];

    /**
     * Fail closed if this is not a test database.
     *
     * `global-setup.ts` performs the same check, but only the integration
     * vitest config loads it — and this class is what actually runs the
     * TRUNCATE. When the contract specs briefly matched the UNIT config's
     * `include`, they ran with no global setup, fell back to `DATABASE_URL`
     * from `.env`, and wiped the development database. Nothing failed; the
     * tests passed.
     *
     * The guard belongs here, next to the destructive operation, so no test
     * runner configuration can route around it.
     */
    if (databaseUrl === undefined || !/_test(\?|$)/.test(databaseUrl)) {
      throw new Error(
        `TestHarness refuses to run against "${(databaseUrl ?? '(unset)').replace(/:[^:@]+@/, ':***@')}".\n` +
          'It TRUNCATEs every table between tests, so the database name must end in `_test`.\n' +
          'Set TEST_DATABASE_URL, or run via `pnpm test:integration`.',
      );
    }

    process.env['DATABASE_URL'] = databaseUrl;

    /**
     * No background relay polling in tests. Otherwise the timer drains the
     * outbox before the test's own `drain()` call and the assertion sees zero —
     * a race that fails more often on a loaded machine, which is the worst kind.
     */
    process.env['OUTBOX_RELAY_ENABLED'] = 'false';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
      controllers: extraControllers,
    }).compile();

    const app = moduleRef.createNestApplication({ logger: false });

    // The real pipeline, from the same function main.ts uses.
    configureApp(app, {
      exposeInternalErrors: true,
      // Matches .env.example, so the contract test exercises a real allowlist.
      corsOrigins: ['http://localhost:5173'],
    });

    await app.init();

    return new TestHarness(
      app,
      app.get(PrismaService),
      app.get(Redis),
    );
  }

  get http(): request.Agent {
    return request(this.app.getHttpServer() as App);
  }

  /**
   * Wipe state between tests.
   *
   * TRUNCATE ... CASCADE rather than deleting in dependency order: the order
   * is a detail that changes every time a table is added, and getting it wrong
   * produces a foreign-key error in a teardown that nobody reads.
   *
   * Redis is flushed too — a denylist entry surviving into the next test would
   * reject a perfectly good token and look like an auth bug.
   */
  async reset(): Promise<void> {
    await this.prisma.$executeRawUnsafe(
      'TRUNCATE TABLE audit_entries, sessions, password_credentials, identities, outbox_events, search_index_entries RESTART IDENTITY CASCADE',
    );
    await this.redis.flushdb();
  }

  async stop(): Promise<void> {
    await this.app.close();
  }
}

/** Pulls the refresh cookie out of a `set-cookie` header. */
export const readRefreshCookie = (headers: Record<string, unknown>): string | null => {
  const raw = headers['set-cookie'];
  const cookies = Array.isArray(raw) ? (raw as string[]) : typeof raw === 'string' ? [raw] : [];

  for (const cookie of cookies) {
    const [pair] = cookie.split(';');
    const [name, value] = pair?.split('=') ?? [];
    if (name === REFRESH_COOKIE) {
      // An empty value is the clear-cookie response, not a usable token.
      return value === undefined || value === '' ? null : value;
    }
  }
  return null;
};

export const refreshCookieHeader = (token: string): string => `${REFRESH_COOKIE}=${token}`;
