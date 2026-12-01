import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

/**
 * Regression guard for the architecture rules (IMPLEMENTATION_PLAN.md §2.1/§2.2).
 *
 * WHY THIS EXISTS
 * ---------------
 * `pnpm lint` runs against clean source, so it passes whether the boundary
 * rules are working or doing nothing at all. That failure mode is not
 * hypothetical: the config once classified every dependency as "unknown"
 * (missing TypeScript resolver) and enforced nothing while looking correct.
 * Green CI proved only that clean code is clean.
 *
 * This test closes that hole by asserting the rules REJECT known-bad code, so
 * a silently disabled config fails the build instead of passing it.
 *
 * HOW
 * ---
 * `test/architecture/fixture/` is a miniature source tree (two modules, alpha
 * and beta) containing both legal imports and deliberate violations. We run the
 * real ESLint binary against it with cwd set to the fixture, which is what
 * rebases the `boundaries/elements` path patterns onto the fixture. Its
 * `eslint.config.mjs` re-exports the real config rather than copying it.
 *
 * The fixture lives under `test/`, outside `tsconfig.json`'s `include`, so its
 * deliberate violations never reach typecheck, build, or `eslint src`.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(here, 'fixture');
const apiDir = path.resolve(here, '..', '..');
const eslintBin = path.join(apiDir, 'node_modules', '.bin', 'eslint');

interface LintMessage {
  ruleId: string | null;
  message: string;
  line: number;
}

interface LintResult {
  filePath: string;
  messages: LintMessage[];
}

/** Violations, keyed by fixture-relative path, with the rule each must trip. */
const EXPECTED_VIOLATIONS: ReadonlyArray<readonly [file: string, ruleId: string]> = [
  ['src/modules/alpha/domain/violation-imports-shared-infrastructure.ts', 'boundaries/element-types'],
  ['src/modules/alpha/domain/violation-imports-own-application.ts', 'boundaries/element-types'],
  ['src/modules/alpha/domain/violation-imports-other-module.ts', 'boundaries/element-types'],
  ['src/modules/alpha/application/violation-deep-cross-module.ts', 'boundaries/element-types'],
  ['src/modules/alpha/interface/violation-imports-other-module.ts', 'boundaries/element-types'],
  ['src/shared/kernel/violation-imports-feature-module.ts', 'boundaries/element-types'],
  ['src/modules/alpha/application/violation-aliased-deep-import.ts', 'no-restricted-imports'],
  // Even a module ROOT is off-limits to the assistant's orchestrator.
  ['src/modules/assistant/application/orchestrator/violation-imports-domain-module.ts', 'no-restricted-imports'],
];

/** Files whose imports are legal and must produce no architecture errors. */
const LEGAL_FILES: readonly string[] = [
  'src/shared/kernel/index.ts',
  'src/shared/persistence/prisma.service.ts',
  'src/modules/alpha/domain/alpha.entity.ts',
  'src/modules/alpha/application/alpha.use-case.ts',
  'src/modules/alpha/infrastructure/alpha.repository.ts',
  'src/modules/alpha/interface/alpha.controller.ts',
  'src/modules/alpha/alpha.module.ts',
  'src/modules/beta/domain/beta.entity.ts',
  'src/modules/beta/application/beta.use-case.ts',
  'src/modules/beta/beta.module.ts',
  'src/modules/assistant/application/orchestrator/orchestrator.ts',
];

const ARCHITECTURE_RULES = new Set(['boundaries/element-types', 'no-restricted-imports']);

let resultsByFile: Map<string, LintMessage[]>;

const messagesFor = (relativePath: string): LintMessage[] => {
  const messages = resultsByFile.get(relativePath);
  if (messages === undefined) {
    throw new Error(
      `ESLint reported no result for fixture file "${relativePath}". ` +
        `It was either not linted or the path changed. Linted files:\n` +
        [...resultsByFile.keys()].sort().join('\n'),
    );
  }
  return messages;
};

beforeAll(async () => {
  expect(existsSync(eslintBin), `ESLint binary not found at ${eslintBin}`).toBe(true);

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(eslintBin, ['src', '--format', 'json'], {
      cwd: fixtureDir,
      // The fixture is deliberately full of errors, so a large buffer matters
      // more than usual — a truncated stdout would surface as a JSON parse error.
      maxBuffer: 20 * 1024 * 1024,
    }));
  } catch (error) {
    // Expected path: ESLint exits 1 when it finds errors, and the report we
    // need is still on stdout. Anything without parseable stdout is a real
    // failure (config crash, missing plugin) and must not be swallowed.
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    if (!failure.stdout) {
      throw new Error(
        `ESLint failed to run against the fixture.\n${failure.stderr ?? failure.message ?? ''}`,
      );
    }
    stdout = failure.stdout;
  }

  const results = JSON.parse(stdout) as LintResult[];
  resultsByFile = new Map(
    results.map((result) => [
      path.relative(fixtureDir, result.filePath).split(path.sep).join('/'),
      result.messages,
    ]),
  );
}, 120_000);

describe('architecture boundary rules', () => {
  it('lints every fixture file (a config that matches nothing would pass vacuously)', () => {
    const expectedFiles = [...EXPECTED_VIOLATIONS.map(([file]) => file), ...LEGAL_FILES];
    expect([...resultsByFile.keys()].sort()).toEqual([...expectedFiles].sort());
  });

  it.each(EXPECTED_VIOLATIONS)('rejects %s via %s', (file, ruleId) => {
    const tripped = messagesFor(file).filter((message) => message.ruleId === ruleId);

    expect(
      tripped.length,
      `Expected "${file}" to trip ${ruleId}, but it did not. ` +
        `This means the architecture rules are no longer enforcing anything. ` +
        `Messages reported: ${JSON.stringify(messagesFor(file))}`,
    ).toBeGreaterThan(0);
  });

  it.each(LEGAL_FILES)('allows %s', (file) => {
    const falsePositives = messagesFor(file).filter(
      (message) => message.ruleId !== null && ARCHITECTURE_RULES.has(message.ruleId),
    );

    expect(
      falsePositives,
      `"${file}" contains only legal imports but was flagged. ` +
        `Over-strict rules push developers toward blanket disables, which is ` +
        `how enforcement dies quietly.`,
    ).toEqual([]);
  });
});
