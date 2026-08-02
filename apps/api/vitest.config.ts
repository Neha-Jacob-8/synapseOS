import { defineConfig } from 'vitest/config';
import tsconfigPaths from 'vite-tsconfig-paths';

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.spec.ts', 'test/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      // Composition roots and generated code carry no logic worth covering.
      exclude: ['src/main.ts', 'src/**/*.module.ts', 'src/openapi/**', 'dist/**'],
    },
  },
});
