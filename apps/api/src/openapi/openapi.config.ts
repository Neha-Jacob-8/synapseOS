import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import type { INestApplication } from '@nestjs/common';

/**
 * OpenAPI document construction.
 *
 * This is THE contract with the frontend (§2.5). Because the frontend is built
 * externally in Google AI Studio, we lose the compile-time breakage detection an
 * in-repo client would have given us — so the spec must be (a) generated from
 * the same decorators that validate requests at runtime, and (b) committed, so
 * every change is a reviewable diff.
 *
 * Shared between the running app (`/api/docs`) and the generator script, so the
 * served docs and the committed artifact can never disagree.
 */

export const API_VERSION = '0.1.0';

export const buildOpenApiDocument = (app: INestApplication): OpenAPIObject => {
  const config = new DocumentBuilder()
    .setTitle('SynapseOS API')
    .setDescription(
      [
        'AI-powered enterprise workspace platform.',
        '',
        '**This spec is the frontend contract.** The web client is built in Google',
        'AI Studio from this document; it is not maintained in the API repository.',
        '',
        '### Conventions',
        '- Errors use RFC 7807 `application/problem+json` with a stable `code` field.',
        '- Every response carries an `x-request-id` header; quote it in bug reports.',
        '- All workspace data is scoped to a single employee. Endpoints never return',
        '  another user\'s records, regardless of the caller\'s role.',
      ].join('\n'),
    )
    .setVersion(API_VERSION)
    .addBearerAuth(
      { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      'access-token',
    )
    .addTag('health', 'Liveness and readiness probes')
    .build();

  return SwaggerModule.createDocument(app, config, {
    // Keeps generated client method names stable across refactors.
    operationIdFactory: (controllerKey: string, methodKey: string) =>
      `${controllerKey.replace(/Controller$/, '')}_${methodKey}`,
  });
};
