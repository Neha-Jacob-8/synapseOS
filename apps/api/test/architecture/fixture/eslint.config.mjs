/**
 * The fixture lints with the REAL config — re-exported, not copied.
 *
 * Copying would defeat the purpose: the guard exists to prove that the config
 * shipped in `apps/api/eslint.config.mjs` still rejects violations. A duplicate
 * would drift, keep passing, and tell us nothing about the real one.
 *
 * ESLint resolves a flat config's `files` patterns relative to the config file
 * it loaded, so re-exporting from here rebases `src/**\/*.ts` (and the
 * `boundaries/elements` patterns, via cwd) onto this fixture directory.
 */
export { default } from '../../../eslint.config.mjs';
