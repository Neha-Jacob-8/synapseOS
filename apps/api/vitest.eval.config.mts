import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';

/**
 * Live evaluation of the assistant against the real model (Phase 7 exit
 * criteria 1 and 6). NOT part of CI: it needs GROQ_API_KEY, spends tokens,
 * and asserts on model behaviour, which is probabilistic. Run it deliberately
 * — after changing a prompt, a tool, or the model — with `pnpm test:eval`.
 *
 * Same database guards as the integration suite: it seeds and truncates the
 * `_test` database.
 */
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    globals: true,
    environment: 'node',
    include: ['test/eval/**/*.eval.ts'],
    globalSetup: ['test/integration/global-setup.ts'],
    setupFiles: ['test/integration/setup-env.ts'],
    fileParallelism: false,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 180_000,
    hookTimeout: 120_000,
    // One question at a time: the free tier's per-minute token limit is the
    // binding constraint, not wall-clock time.
    sequence: { concurrent: false },
  },
});
