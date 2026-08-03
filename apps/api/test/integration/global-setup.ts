import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Bring the test database up to the current schema before anything runs.
 *
 * `migrate deploy` rather than `db push`: it applies the same migration files
 * production will, so a migration that works locally but fails on a populated
 * database fails here too, not on release day.
 */
export const setup = (): void => {
  const url = process.env['TEST_DATABASE_URL'] ?? process.env['DATABASE_URL'];

  if (url === undefined) {
    throw new Error(
      'TEST_DATABASE_URL (or DATABASE_URL) must be set to run integration tests.\n' +
        'Locally: docker compose up -d, then create the synapseos_test database.',
    );
  }

  if (!/_test(\?|$)/.test(url)) {
    // These tests TRUNCATE tables. Pointing them at a development database
    // that happens to have real data in it is a bad afternoon.
    throw new Error(
      `Refusing to run integration tests against "${url.replace(/:[^:@]+@/, ':***@')}" — ` +
        'the database name must end in `_test`.',
    );
  }

  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy'], {
    cwd: apiDir,
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'inherit',
  });
};
