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
      'boundaries/include': ['src/**/*.ts'],
      'boundaries/elements': [
        // Order matters: first match wins. Most specific first.
        {
          type: 'module-domain',
          pattern: 'src/modules/*/domain/**/*.ts',
          mode: 'full',
          capture: ['moduleName'],
        },
        {
          type: 'module-application',
          pattern: 'src/modules/*/application/**/*.ts',
          mode: 'full',
          capture: ['moduleName'],
        },
        {
          type: 'module-infrastructure',
          pattern: 'src/modules/*/infrastructure/**/*.ts',
          mode: 'full',
          capture: ['moduleName'],
        },
        {
          type: 'module-interface',
          pattern: 'src/modules/*/interface/**/*.ts',
          mode: 'full',
          capture: ['moduleName'],
        },
        {
          // The module root: DI wiring + the module's public surface.
          // This is the ONLY element other modules may import.
          type: 'module-root',
          pattern: 'src/modules/*/*.ts',
          mode: 'full',
          capture: ['moduleName'],
        },
        {
          type: 'shared',
          pattern: 'src/shared/**/*.ts',
          mode: 'full',
        },
        {
          type: 'composition-root',
          pattern: 'src/*.ts',
          mode: 'full',
        },
        {
          type: 'openapi',
          pattern: 'src/openapi/**/*.ts',
          mode: 'full',
        },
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
              allow: ['shared', ['module-domain', { moduleName: SAME_MODULE }]],
              message:
                'domain/ must not depend on any outer layer or another module. ' +
                'Entities stay free of persistence, HTTP, and cross-module coupling.',
            },

            // ---- application: use cases + ports. May use its own domain. ----
            {
              from: ['module-application'],
              allow: [
                'shared',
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
                'shared',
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
                'shared',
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
                'shared',
                ['module-domain', { moduleName: SAME_MODULE }],
                ['module-application', { moduleName: SAME_MODULE }],
                ['module-infrastructure', { moduleName: SAME_MODULE }],
                ['module-interface', { moduleName: SAME_MODULE }],
                'module-root',
              ],
            },

            // ---- shared kernel: self-contained. ----
            {
              from: ['shared'],
              allow: ['shared'],
              message:
                'shared/ is the kernel — it must not depend on any feature module.',
            },

            // ---- composition root / openapi: wire everything. ----
            {
              from: ['composition-root', 'openapi'],
              allow: ['shared', 'module-root', 'composition-root', 'openapi'],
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
