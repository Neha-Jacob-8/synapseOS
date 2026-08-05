/**
 * Emits `openapi.json` at the repository root.
 *
 *   pnpm openapi:generate   writes the spec
 *   pnpm openapi:check      fails if the committed spec is stale (CI gate)
 *
 * The check is what makes the committed artifact trustworthy: without it, the
 * spec silently rots the first time someone changes a DTO and forgets to
 * regenerate, and the AI Studio client is then generated from a lie (§2.5).
 *
 * Runs from `dist/`, not through tsx, and that is deliberate. Booting the app
 * requires NestJS to resolve constructor dependencies from `design:paramtypes`
 * metadata, which esbuild-based runners silently omit; every injected
 * dependency then arrives as `undefined` and the spec generation dies
 * somewhere unrelated. `tsc` emits the metadata, so the build output is the
 * only faithful way to boot the real application graph.
 */

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppModule } from '../app.module';
import { configureApp } from '../app.setup';
import { buildOpenApiDocument } from './openapi.config';

const SPEC_PATH = resolve(__dirname, '../../../../openapi.json');

const serialize = (document: unknown): string => `${JSON.stringify(document, null, 2)}\n`;

async function main(): Promise<void> {
  const checkOnly = process.argv.includes('--check');

  // `logger: false` keeps Nest's startup banner out of CI output.
  const app = await NestFactory.create(AppModule, { logger: false });
  /**
   * The SAME setup the server uses. Without it the document is generated from
   * unprefixed, unversioned routes — the spec says `/accounts`, the server
   * serves `/api/v1/accounts`, and the generated client 404s on every call.
   */
  configureApp(app, { exposeInternalErrors: false, corsOrigins: [] });
  // `init()` (not `listen()`) — routes are registered without binding a port.
  await app.init();

  const document = buildOpenApiDocument(app);
  const generated = serialize(document);

  await app.close();

  if (!checkOnly) {
    await writeFile(SPEC_PATH, generated, 'utf8');
    const pathCount = Object.keys(document.paths ?? {}).length;
    console.log(`✓ Wrote openapi.json (${pathCount} path${pathCount === 1 ? '' : 's'})`);
    return;
  }

  if (!existsSync(SPEC_PATH)) {
    console.error('✗ openapi.json is missing. Run: pnpm openapi:generate');
    process.exit(1);
  }

  const committed = await readFile(SPEC_PATH, 'utf8');

  if (committed !== generated) {
    console.error(
      [
        '✗ openapi.json is out of date with the API source.',
        '',
        '  The frontend is generated from this file (IMPLEMENTATION_PLAN.md §2.5),',
        '  so a stale spec means the client is built against an API that no longer',
        '  exists.',
        '',
        '  Fix: pnpm openapi:generate && git add openapi.json',
      ].join('\n'),
    );
    process.exit(1);
  }

  console.log('✓ openapi.json is up to date');
}

main().catch((error: unknown) => {
  console.error('Failed to generate OpenAPI spec:', error);
  process.exit(1);
});
