/**
 * Test environment, applied BEFORE anything imports the application.
 *
 * This has to be a vitest `setupFile` rather than code in the harness, and the
 * reason is not obvious: `@Module({ imports: [ConfigModule.forRoot(...)] })`
 * evaluates `forRoot` when the DECORATOR is evaluated — that is, when
 * `app.module.ts` is first imported. The harness imports it at the top of the
 * file, so by the time `TestHarness.start()` runs and sets `process.env`, the
 * configuration has already been read, validated and cached.
 *
 * Every override the harness made was silently ignored. It looked like it
 * worked because nothing consumed the affected settings until a queue worker
 * arrived and started eating the jobs the tests were asserting on.
 */

const require_ = (name: string, value: string): void => {
  process.env[name] = value;
};

/** Postgres. The harness re-checks this and refuses anything not `*_test`. */
require_(
  'DATABASE_URL',
  process.env['TEST_DATABASE_URL'] ??
    'postgresql://synapseos:synapseos_dev_password@localhost:5433/synapseos_test?schema=public',
);

/**
 * A separate Redis DATABASE from development. `reset()` calls FLUSHDB, and a
 * dev server's workers consume the same queue names — sharing db 0 means tests
 * wipe a running dev server AND have their jobs eaten before they can assert.
 */
require_('REDIS_URL', process.env['TEST_REDIS_URL'] ?? 'redis://localhost:6379/1');

/**
 * No background workers or relay polling. Tests drive `drain()` explicitly;
 * a timer racing them fails more often on a loaded machine, which is the worst
 * kind of flake.
 */
require_('OUTBOX_RELAY_ENABLED', 'false');

require_('NODE_ENV', 'test');

// The Phase 7 single-agent harness is what the assistant suite drives.
require_('ASSISTANT_HARNESS_ENABLED', 'true');
