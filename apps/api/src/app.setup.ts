import { ValidationPipe, VersioningType, type INestApplication } from '@nestjs/common';
import cookieParser from 'cookie-parser';
import { ProblemDetailsFilter } from './shared/http/problem-details.filter';

/**
 * Everything that shapes the HTTP surface, in one place.
 *
 * Three callers need identical behaviour and none of them may drift:
 *
 *   main.ts              the running server
 *   openapi/generate-spec.ts   the committed frontend contract
 *   test/integration/harness.ts the integration suite
 *
 * The prefix and versioning matter most. When the generator applied neither,
 * the spec advertised `/accounts` while the server served `/api/v1/accounts` —
 * a generated client that 404s on every call, with a spec that looks correct
 * in review.
 *
 * CORS, helmet, Swagger UI and `listen()` stay in main.ts: they are properties
 * of a deployed server, not of the API's shape.
 */
export const configureApp = (
  app: INestApplication,
  options: { exposeInternalErrors: boolean },
): void => {
  app.setGlobalPrefix('api', { exclude: ['health', 'health/ready'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  /**
   * The refresh token arrives as an httpOnly cookie (§2.5), so the auth
   * controller needs `request.cookies`. Nothing else reads a cookie — the
   * access token is a bearer header, which is what keeps authenticated calls
   * immune to CSRF.
   */
  app.use(cookieParser());

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip unknown properties
      forbidNonWhitelisted: true, // ...and reject requests that send them
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.useGlobalFilters(new ProblemDetailsFilter(options.exposeInternalErrors));
};
