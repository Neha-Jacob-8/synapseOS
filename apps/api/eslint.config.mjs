import eslint from '@eslint/js';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';

/**
 * Architecture enforcement — IMPLEMENTATION_PLAN.md §2.1 / §2.2.
 *
 * Two independent constraints are encoded here:
 *
 *   1. LAYER boundaries (Clean Architecture). Dependencies point inward only:
 *        interface ──> application ──> domain
 *        infrastructure ──> application ──> domain
 *      `domain` may import nothing but `shared`. This is what keeps entities
 *      free of Prisma types and HTTP concerns.
 *
 *   2. MODULE boundaries (modular monolith). A module may not reach into
 *      another module's internals. Cross-module access goes through the target
 *      module's root barrel (`*.module.ts`) — the published contract — or via
 *      domain events. See §2.3.
 *
 * These are `error`, not `warn`, and they run in CI. A deliberate cross-module
 * deep import must fail the build — that is a Phase 0 exit criterion.
 */

const SAME_MODULE = '${from.moduleName}';

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'prisma/generated/**', '*.config.mjs'],
  },

  eslint.configs.recommended,
  ...tseslint.configs.recommended,

  {
    files: ['src/**/*.ts'],
    plugins: { boundaries },
    settings: {
      /**
       * Required. Without a TypeScript-aware resolver the plugin cannot resolve
       * extensionless `./foo` imports to `foo.ts`, so every dependency is
       * classified "unknown" and the rules below silently never fire — the
       * config looks correct and enforces nothing.
       */
      'import/resolver': {
        typescript: { project: './tsconfig.json' },
      },

      // Folder-mode patterns (the plugin default). Order matters: the layer
      // patterns must precede `src/modules/*`, or everything matches as a root.
      'boundaries/elements': [
        { type: 'module-domain', pattern: 'src/modules/*/domain', capture: ['moduleName'] },
        { type: 'module-application', pattern: 'src/modules/*/application', capture: ['moduleName'] },
        { type: 'module-infrastructure', pattern: 'src/modules/*/infrastructure', capture: ['moduleName'] },
        { type: 'module-interface', pattern: 'src/modules/*/interface', capture: ['moduleName'] },
        // The module root: DI wiring + the module's public surface.
        // This is the ONLY element other modules may import.
        { type: 'module-root', pattern: 'src/modules/*', capture: ['moduleName'] },
        { type: 'openapi', pattern: 'src/openapi' },
        /**
         * `shared` is split in two, and the distinction is load-bearing.
         *
         * `shared/kernel` is pure — Result, branded IDs, Clock, domain errors —
         * and is safe for the domain layer to import. Everything else under
         * `shared/` is infrastructure (Prisma, pino, config, HTTP filters). If
         * both were one element type, `domain/` would be allowed to import
         * PrismaService, which is precisely the coupling this whole config
         * exists to prevent.
         */
        { type: 'shared-kernel', pattern: 'src/shared/kernel' },
        { type: 'shared-infrastructure', pattern: 'src/shared/*' },
        { type: 'composition-root', pattern: 'src' },
      ],
    },
    rules: {
      'boundaries/element-types': [
        'error',
        {
          default: 'disallow',
          message:
            '${file.type} may not import ${dependency.type}. ' +
            'See IMPLEMENTATION_PLAN.md §2.2 (layering) and §2.3 (module boundaries).',
          rules: [
            // ---- domain: the innermost layer. Shared kernel only. ----
            {
              from: ['module-domain'],
              allow: ['shared-kernel', ['module-domain', { moduleName: SAME_MODULE }]],
              message:
                'domain/ must not depend on any outer layer or another module. ' +
                'Entities stay free of persistence, HTTP, and cross-module coupling.',
            },

            // ---- application: use cases + ports. May use its own domain. ----
            {
              from: ['module-application'],
              allow: [
                'shared-kernel',
                ['module-domain', { moduleName: SAME_MODULE }],
                ['module-application', { moduleName: SAME_MODULE }],
                // Cross-module access ONLY via the other module's root barrel.
                'module-root',
              ],
              message:
                'application/ may use its own domain + shared, and may reach other ' +
                'modules only through their root barrel (never their internals).',
            },

            // ---- infrastructure: implements ports defined in application. ----
            {
              from: ['module-infrastructure'],
              allow: [
                'shared-kernel',
                'shared-infrastructure',
                ['module-domain', { moduleName: SAME_MODULE }],
                ['module-application', { moduleName: SAME_MODULE }],
                ['module-infrastructure', { moduleName: SAME_MODULE }],
              ],
              message:
                'infrastructure/ implements ports from its own application layer. ' +
                'It must not reach into another module.',
            },

            // ---- interface: controllers, DTOs, presenters. ----
            {
              from: ['module-interface'],
              allow: [
                'shared-kernel',
                'shared-infrastructure',
                ['module-domain', { moduleName: SAME_MODULE }],
                ['module-application', { moduleName: SAME_MODULE }],
                ['module-interface', { moduleName: SAME_MODULE }],
              ],
              message:
                'interface/ drives its own module\'s use cases. It must not call ' +
                'another module directly — depend on that module\'s contract instead.',
            },

            // ---- module root: DI wiring for its own module. ----
            {
              from: ['module-root'],
              allow: [
                'shared-kernel',
                'shared-infrastructure',
                ['module-domain', { moduleName: SAME_MODULE }],
                ['module-application', { moduleName: SAME_MODULE }],
                ['module-infrastructure', { moduleName: SAME_MODULE }],
                ['module-interface', { moduleName: SAME_MODULE }],
                'module-root',
              ],
            },

            // ---- shared kernel: self-contained. ----
            {
              from: ['shared-kernel'],
              allow: ['shared-kernel'],
              message:
                'shared/kernel is pure — it must not depend on infrastructure or any feature module.',
            },
            {
              from: ['shared-infrastructure'],
              allow: ['shared-kernel', 'shared-infrastructure'],
              message:
                'shared infrastructure may use the kernel, but must not depend on a feature module.',
            },

            // ---- composition root / openapi: wire everything. ----
            {
              from: ['composition-root', 'openapi'],
              allow: [
                'shared-kernel',
                'shared-infrastructure',
                'module-root',
                'composition-root',
                'openapi',
              ],
            },
          ],
        },
      ],

      // Belt-and-braces: even a path-aliased deep import is caught here.
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@modules/*/domain/*', '@modules/*/application/*', '@modules/*/infrastructure/*', '@modules/*/interface/*'],
              message:
                'Deep cross-module import. Import the module root barrel instead (§2.3).',
            },
          ],
        },
      ],

      '@typescript-eslint/no-explicit-any': 'error',

      /**
       * `consistent-type-imports` is deliberately OFF here.
       *
       * NestJS resolves constructor dependencies from `design:paramtypes`
       * metadata, which TypeScript only emits for VALUE imports. The rule's
       * autofix rewrites an injected dependency to `import type`, the metadata
       * silently disappears, and the app dies at boot with "Nest can't resolve
       * dependencies of X". It is a cosmetic rule whose autofixer breaks DI, so
       * it does not belong in a package built on decorators.
       *
       * (It stays enabled in `packages/contracts`, which has no DI.)
       */
      '@typescript-eslint/consistent-type-imports': 'off',

      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },

  /**
   * The chatbot orchestrator holds NO domain access (§3.1, Phase 8 exit
   * criterion 4). Its only tools are the four delegations, and it reaches the
   * specialists through a `delegate` function handed in by its caller. So it
   * may not import any other module — not even through a module root, which
   * the rules above would allow — nor the agent factories themselves.
   */
  {
    files: ['src/modules/assistant/application/orchestrator/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['../../../*/**', '!../../../../**', '@modules/*', '@modules/*/**', '!@modules/assistant/**'],
              message:
                'The orchestrator may not import a domain module. It only delegates to sub-agents (§3.1).',
            },
            {
              group: ['../agents', '../agents/**'],
              message:
                'The orchestrator may not build agents itself; it receives a `delegate` function bound to the scope.',
            },
          ],
        },
      ],
    },
  },

  // Tests may reach wherever they need to.
  {
    files: ['src/**/*.spec.ts', 'src/**/*.test.ts', 'test/**/*.ts'],
    rules: {
      'boundaries/element-types': 'off',
      'no-restricted-imports': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
