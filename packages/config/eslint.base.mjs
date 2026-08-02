import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * Shared lint baseline for every TypeScript workspace.
 *
 * Architecture-specific rules (Clean Architecture layering, modular-monolith
 * module boundaries) are NOT here — they live in `apps/api/eslint.config.mjs`,
 * because they only make sense where modules exist.
 */
export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', '*.config.mjs'],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
);
