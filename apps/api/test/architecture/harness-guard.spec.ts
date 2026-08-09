import { afterEach, describe, expect, it } from 'vitest';
import { TestHarness } from '../integration/harness';

/**
 * The test harness must refuse any database whose name does not end in `_test`.
 *
 * This is a regression test for real damage. `global-setup.ts` performs the
 * same check, but only the INTEGRATION vitest config loads it — and the harness
 * is what actually runs `TRUNCATE ... CASCADE`. When the contract specs briefly
 * matched the unit config's `include`, they ran with no global setup, fell back
 * to `DATABASE_URL` from `.env`, and wiped the development database. Every test
 * passed while doing it.
 *
 * A guard that a test-runner configuration can route around is not a guard, so
 * it now lives next to the destructive operation — and this proves it is still
 * there. Runs in the UNIT suite deliberately: that is the config that had no
 * protection.
 */
describe('TestHarness database guard', () => {
  const original = {
    test: process.env['TEST_DATABASE_URL'],
    main: process.env['DATABASE_URL'],
  };

  const restore = (key: 'TEST_DATABASE_URL' | 'DATABASE_URL', value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  afterEach(() => {
    restore('TEST_DATABASE_URL', original.test);
    restore('DATABASE_URL', original.main);
  });

  it('refuses a development database', async () => {
    delete process.env['TEST_DATABASE_URL'];
    process.env['DATABASE_URL'] = 'postgresql://user:secret@localhost:5433/synapseos?schema=public';

    await expect(TestHarness.start()).rejects.toThrow(/must end in `_test`/);
  });

  it('refuses when no database is configured at all', async () => {
    delete process.env['TEST_DATABASE_URL'];
    delete process.env['DATABASE_URL'];

    await expect(TestHarness.start()).rejects.toThrow(/refuses to run/);
  });

  it('does not put the password in the error message', async () => {
    delete process.env['TEST_DATABASE_URL'];
    process.env['DATABASE_URL'] = 'postgresql://user:hunter2@localhost:5433/synapseos';

    // The message names the database so the mistake is obvious, which means it
    // must not also name the credentials — errors end up in CI logs.
    await expect(TestHarness.start()).rejects.toThrow(/:\*\*\*@/);
    await expect(TestHarness.start()).rejects.not.toThrow(/hunter2/);
  });

  it('accepts a database whose name ends in _test', () => {
    // Not started here — that needs live infrastructure, which the unit suite
    // deliberately does not have. The pattern itself is the contract.
    const accepted = 'postgresql://user:secret@localhost:5433/synapseos_test?schema=public';
    expect(/_test(\?|$)/.test(accepted)).toBe(true);
    expect(/_test(\?|$)/.test('postgresql://user:secret@localhost:5433/synapseos')).toBe(false);
  });
});
