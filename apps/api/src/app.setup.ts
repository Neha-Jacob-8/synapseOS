import helmet from 'helmet';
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
 * CORS lives here too, even though the allowlist itself is deployment config.
 * The frontend is always a different origin (§2.5), so the preflight response
 * is as load-bearing as any response body — and while it sat in main.ts alone,
 * no test could reach it. Helmet, Swagger UI and `listen()` stay in main.ts:
 * those really are properties of a deployed server.
 */
export const configureApp = (
  app: INestApplication,
  options: {
    exposeInternalErrors: boolean;
    /** Exact origins. Empty disables CORS entirely (the spec generator). */
    corsOrigins: readonly string[];
  },
): void => {
  /**
   * Security headers (Phase 10), applied here rather than in main.ts so the
   * test harness — which builds the app through this same function — proves
   * they are present. The API serves JSON only, so the production CSP is the
   * strictest possible: nothing may load from a response. Swagger UI (only
   * when internal errors are exposed, i.e. outside production) needs inline
   * script and style, so CSP is off there.
   */
  app.use(
    helmet({
      contentSecurityPolicy: options.exposeInternalErrors
        ? false
        : { useDefaults: false, directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
      strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  app.setGlobalPrefix('api', { exclude: ['health', 'health/ready'] });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });

  /**
   * Authenticated responses must never be cached.
   *
   * Express turns on ETags by default, and Nest inherits that. Every response
   * therefore carried a validator but no `Cache-Control`, which left two
   * problems:
   *
   *   1. PRIVACY. An employee list or an audit trail could be written to the
   *      browser's on-disk cache and survive logout — on a shared machine, the
   *      next person can read it out of the profile directory. This is an HR
   *      tool; those responses are exactly the ones that must not persist.
   *
   *   2. CORRECTNESS. Responses came back 304 Not Modified, and `fetch()`
   *      reports `response.ok === false` for a 304. Any client that branches on
   *      `ok` treats a perfectly good cached response as a failure, so the page
   *      breaks intermittently — only once the browser has something cached,
   *      which is why it looks random.
   *
   * `no-store` is stronger than `no-cache`: it forbids writing the response
   * down at all, rather than merely requiring revalidation. ETag generation is
   * switched off with it, since a validator is pointless once nothing is stored
   * and hashing every response body costs real CPU.
   */
  app.getHttpAdapter().getInstance().set('etag', false);
  app.use((_request: unknown, response: { setHeader: (k: string, v: string) => void }, next: () => void) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });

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

  if (options.corsOrigins.length > 0) {
    /**
     * `credentials: true` is required for the refresh cookie, and it is exactly
     * why `origin` is an explicit allowlist and never `*`. The two are mutually
     * exclusive per the CORS spec: a browser silently drops a credentialed
     * response carrying a wildcard, so the mistake surfaces as "auth randomly
     * stopped working" rather than as an error anyone can act on.
     */
    app.enableCors({
      origin: [...options.corsOrigins],
      credentials: true,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id'],
      exposedHeaders: ['X-Request-Id'],
      maxAge: 86_400,
    });
  }
};
