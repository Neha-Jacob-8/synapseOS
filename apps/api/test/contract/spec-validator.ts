import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Validates live responses against the COMMITTED openapi.json.
 *
 * `openapi:check` already proves the committed spec matches what the decorators
 * currently generate. That is a weaker guarantee than it sounds: it compares
 * the spec to itself, in effect, and says nothing about whether either one
 * describes the bytes the server actually sends. A handler returning a field
 * the DTO never declared passes that check happily.
 *
 * This closes the gap. The frontend is generated from this file (§2.5), so a
 * spec that lies is a client built against an API that does not exist — and
 * the failure lands in someone else's codebase, hours later, looking like
 * their bug.
 */

const SPEC_PATH = path.resolve(__dirname, '../../../../openapi.json');

interface OpenApiDocument {
  paths: Record<string, Record<string, OpenApiOperation>>;
  components?: { schemas?: Record<string, unknown> };
}

interface OpenApiOperation {
  operationId?: string;
  responses?: Record<string, { content?: Record<string, { schema?: unknown }> }>;
  security?: unknown[];
}

export class SpecValidator {
  private readonly ajv: Ajv2020;
  private readonly cache = new Map<string, ValidateFunction>();

  private constructor(readonly document: OpenApiDocument) {
    this.ajv = new Ajv2020({
      // The spec documents the fields a client can rely on. A response carrying
      // MORE than that is not a contract break, and failing on it would make
      // every additive change a red build.
      strict: false,
      allErrors: true,
    });
    addFormats(this.ajv);

    // Registered so `$ref: '#/components/schemas/X'` resolves.
    this.ajv.addSchema(
      { $id: 'openapi', components: { schemas: this.document.components?.schemas ?? {} } },
      'openapi',
    );
  }

  static load(): SpecValidator {
    return new SpecValidator(JSON.parse(readFileSync(SPEC_PATH, 'utf8')) as OpenApiDocument);
  }

  /** Every path the spec advertises, as `METHOD /path`. */
  operations(): string[] {
    const operations: string[] = [];
    for (const [route, methods] of Object.entries(this.document.paths)) {
      for (const method of Object.keys(methods)) {
        operations.push(`${method.toUpperCase()} ${route}`);
      }
    }
    return operations.sort();
  }

  /** True when the operation requires a bearer token per the spec. */
  requiresAuth(method: string, route: string): boolean {
    const operation = this.document.paths[route]?.[method.toLowerCase()];
    return Array.isArray(operation?.security) && operation.security.length > 0;
  }

  /**
   * Throws with a readable report when `body` does not match the schema the
   * spec declares for that operation and status.
   */
  assertResponse(method: string, route: string, status: number, body: unknown): void {
    const operation = this.document.paths[route]?.[method.toLowerCase()];
    if (operation === undefined) {
      throw new Error(`Spec has no operation for ${method} ${route}`);
    }

    const schema = operation.responses?.[String(status)]?.content?.['application/json']?.schema;

    // No documented JSON body (204, or a response the spec only describes
    // textually). Nothing to validate, and that is not a failure.
    if (schema === undefined) return;

    const key = `${method} ${route} ${status}`;
    let validate = this.cache.get(key);
    if (validate === undefined) {
      validate = this.ajv.compile({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        ...(schema as object),
        components: { schemas: this.document.components?.schemas ?? {} },
      });
      this.cache.set(key, validate);
    }

    if (!validate(body)) {
      const problems = (validate.errors ?? [])
        .map((error) => `    ${error.instancePath || '(root)'} ${error.message}`)
        .join('\n');
      throw new Error(
        `Response does not match the published contract for ${key}:\n${problems}\n` +
          `  Received: ${JSON.stringify(body).slice(0, 400)}\n\n` +
          `  The frontend is generated from openapi.json, so this mismatch becomes\n` +
          `  a runtime bug in the client, not a build error here.`,
      );
    }
  }
}
