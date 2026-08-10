import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';

/**
 * Integration tests: a real Nest app, a real Postgres, a real Redis.
 *
 * Separate from the unit config so `pnpm test` stays fast and needs no
 * infrastructure, while the suite that proves the Phase 1 exit criteria
 * (IMPLEMENTATION_PLAN.md) can talk to actual dependencies. Mocking the
 * database here would defeat the point — the properties being verified are
 * things like "the audit row was written" and "the session row is revoked".
 */
export default defineConfig({
  /**
   * SWC, not the default esbuild transform. This is not a performance choice.
   *
   * NestJS resolves constructor dependencies from `design:paramtypes` metadata,
   * which only TypeScript and SWC emit — esbuild drops it silently. The
   * symptom is not a build error: the app boots, every injected dependency is
   * `undefined`, and the first request fails with something like "Cannot read
   * properties of undefined (reading 'run')" from deep inside a service.
   */
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    globals: true,
    environment: 'node',
    include: ['test/integration/**/*.spec.ts', 'test/contract/**/*.spec.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    /**
     * Runs before the test file — and therefore before it imports AppModule.
     * That ordering is load-bearing: ConfigModule reads and caches env at
     * import time, so anything set later is ignored. See setup-env.ts.
     */
    setupFiles: ['test/integration/setup-env.ts'],
    /**
     * One process, one file at a time. These tests truncate shared tables
     * between cases; running files in parallel against one database makes them
     * flaky in a way that looks like a real bug.
     */
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    // Argon2id is deliberately slow, and several tests log in more than once.
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
