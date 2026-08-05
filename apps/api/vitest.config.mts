import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    /**
     * Integration AND contract tests need a live Postgres and Redis, so both
     * run from `vitest.integration.config.mts` under `pnpm test:integration`.
     * Keeping them out of here means `pnpm test` needs no infrastructure and
     * stays fast enough to run on every save.
     */
    exclude: ['node_modules/**', 'dist/**', 'test/integration/**', 'test/contract/**'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Composition roots and generated code carry no logic worth covering.
      exclude: ['src/main.ts', 'src/**/*.module.ts', 'src/openapi/**', 'dist/**'],
    },
  },
});
