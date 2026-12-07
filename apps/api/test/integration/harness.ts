import { type INestApplication, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import Redis from 'ioredis';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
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
    private readonly baseUrl: string,
  ) {}

  /**
   * `extraControllers` mount inside the real application, behind the real
   * global guards. Phase 1 ships no endpoint that reads workspace content —
   * tasks arrive in Phase 3 — so the only way to prove the scope guard works
   * end to end today is to give it something to guard. A probe controller in
   * `test/` does that without adding a route to the product.
   */
  /**
   * `overrides` replace providers with test doubles — for the few ports that
   * would otherwise call a paid third-party API (transcription). Everything
   * else stays real.
   */
  static async start(
    extraControllers: Type<unknown>[] = [],
    overrides: readonly ProviderOverride[] = [],
  ): Promise<TestHarness> {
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

    /**
     * Setting env HERE would be too late — ConfigModule reads and caches it
     * when app.module.ts is imported, which happens at the top of this file.
     * `test/integration/setup-env.ts` does it before that. What remains here
     * are the GUARDS, which still catch a misconfigured run.
     */
    const redisUrl = process.env['REDIS_URL'] ?? '';
    if (redisUrl === '' || /^\/?(0)?$/.test(new URL(redisUrl).pathname)) {
      throw new Error(
        `TestHarness refuses Redis database 0 ("${redisUrl}"). It calls FLUSHDB between ` +
          'tests, which would wipe a running development server. Use /1 or higher.',
      );
    }

    const builder = Test.createTestingModule({
      imports: [AppModule],
      controllers: extraControllers,
    });
    for (const override of overrides) {
      builder.overrideProvider(override.provide).useValue(override.useValue);
    }
    const moduleRef = await builder.compile();

    const app = moduleRef.createNestApplication({ logger: false });

    // The real pipeline, from the same function main.ts uses.
    configureApp(app, {
      exposeInternalErrors: true,
      // Matches .env.example, so the contract test exercises a real allowlist.
      corsOrigins: ['http://localhost:5173'],
    });

    /**
     * Listen ONCE, on loopback only. Handing supertest the bare server makes
     * it listen on a fresh ephemeral port on every interface for every
     * request — and when another process already holds that port number on
     * 127.0.0.1 (editors' language servers do), the more specific binding
     * wins and the request lands in that process. The symptom was a random
     * empty-bodied 404 or ECONNRESET a few times per run. Binding 127.0.0.1
     * explicitly lets the OS refuse a port that is already taken.
     */
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;

    return new TestHarness(
      app,
      app.get(PrismaService),
      app.get(Redis),
      `http://127.0.0.1:${port}`,
    );
  }

  get http(): ReturnType<typeof request> {
    return request(this.baseUrl);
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
    // Every table, discovered rather than listed. A hardcoded list relied on
    // CASCADE from `identities` to reach the rest, and silently skipped any
    // table with no foreign key to it — assistant usage rows leaked between
    // tests until this changed.
    const tables = await this.prisma.$queryRawUnsafe<Array<{ tablename: string }>>(
      // Migration bookkeeping for both implementations (Prisma and, from the
      // Python port, Alembic) is the one thing a reset must leave alone.
      "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename NOT IN ('_prisma_migrations', 'alembic_version')",
    );
    await this.prisma.$executeRawUnsafe(
      `TRUNCATE TABLE ${tables.map(({ tablename }) => `"${tablename}"`).join(', ')} RESTART IDENTITY CASCADE`,
    );
    await this.redis.flushdb();
  }

  async stop(): Promise<void> {
    await this.app.close();
  }
}

export interface ProviderOverride {
  readonly provide: abstract new (...args: never[]) => unknown;
  readonly useValue: unknown;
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
