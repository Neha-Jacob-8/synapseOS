import { z } from 'zod';

/**
 * Environment schema — validated once at boot, never read via `process.env`
 * anywhere else (IMPLEMENTATION_PLAN.md Phase 0).
 *
 * The point is fail-fast: a missing DATABASE_URL should stop the process on
 * startup with a clear message, not surface as a confusing runtime error on the
 * first request an hour later.
 */

/**
 * Env values are strings, and `z.coerce.boolean()` applies JS truthiness — so
 * the string "false" coerces to TRUE. Any flag using it is stuck on, and the
 * failure is invisible because the config looks correct.
 */
const boolean = (defaultValue: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(defaultValue ? 'true' : 'false')
    .transform((value) => value === 'true' || value === '1');

/**
 * An env var present but empty means "not set".
 *
 * `.optional()` alone does not cover it: `GROQ_API_KEY=` in a .env file is the
 * empty STRING, not undefined, so a `.min(1)` optional field rejects it and
 * the app refuses to boot over a variable the user deliberately left blank.
 * Commenting the line out works and setting it to nothing does not, which is
 * a distinction nobody should have to discover.
 */
const optionalString = () =>
  z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().min(1).optional(),
  );

const csv = (value: string): string[] =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),

    // Object storage (S3-compatible; RustFS locally).
    STORAGE_ENDPOINT: z.string().url(),
    STORAGE_REGION: z.string().default('us-east-1'),
    STORAGE_ACCESS_KEY_ID: z.string().min(1),
    STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
    STORAGE_BUCKET_DOCUMENTS: z.string().min(1).default('synapseos-documents'),
    STORAGE_BUCKET_AUDIO: z.string().min(1).default('synapseos-audio'),
    STORAGE_FORCE_PATH_STYLE: boolean(true),

    /**
     * CORS allowlist. Required from Phase 0 because the frontend is built
     * externally in AI Studio and is therefore always cross-origin (§2.5).
     * Comma-separated exact origins — no wildcards, since the auth design
     * needs `credentials: 'include'` and `Access-Control-Allow-Origin: *`
     * is invalid with credentials.
     */
    CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:5173').transform(csv),

    /**
     * Run the outbox relay in this process (§3.2).
     *
     * Every replica polling the same table means N times the queries and N
     * publishes of each event. Job ids make that safe rather than correct — it
     * is still wasted work. Run it on one instance, or on a dedicated worker.
     * Tests set this false so they can drive `drain()` deterministically
     * instead of racing a timer.
     */
    OUTBOX_RELAY_ENABLED: boolean(true),

    /**
     * Access-token signing key (Phase 1). HS256 with a shared secret is the
     * right choice for a single-tenant monolith: there is exactly one issuer
     * and one verifier, so asymmetric keys would add key distribution for no
     * benefit. Revisit if a second service ever needs to verify tokens.
     *
     * 32 characters minimum — a short secret makes HS256 brute-forceable
     * offline from a single captured token.
     */
    JWT_SECRET: z.string().min(32),

    /**
     * Short by design. The access token is a bearer credential that no
     * database check can revoke mid-flight, so its lifetime IS the revocation
     * delay for anything the denylist misses. Ten minutes trades a refresh
     * round-trip for a bounded exposure window.
     */
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),

    /** Rotating refresh token lifetime — how long "stay logged in" lasts. */
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),

    /** How long a temporary password issued by HR/Admin stays usable. */
    TEMPORARY_PASSWORD_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(72),

    /**
     * Refresh-cookie SameSite policy (§2.5). The AI Studio frontend is always
     * cross-origin, which requires `None` — and browsers only accept
     * `SameSite=None` together with `Secure`, i.e. over HTTPS. Local
     * development over http:// therefore defaults to `lax`; production is
     * forced to `none` below.
     */
    AUTH_COOKIE_SAMESITE: z.enum(['lax', 'strict', 'none']).default('lax'),

    /** Set when API and frontend share a registrable domain, e.g. `.example.com`. */
    AUTH_COOKIE_DOMAIN: optionalString(),

    /**
     * Bootstrap Admin. Applied by `pnpm db:seed` on an empty identities table
     * and never again — the first account cannot be created through the API,
     * because creating an account requires an authenticated Admin.
     */
    BOOTSTRAP_ADMIN_EMAIL: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().email().optional(),
    ),
    BOOTSTRAP_ADMIN_PASSWORD: z.preprocess(
      (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
      z.string().min(12).optional(),
    ),

    /**
     * Groq serves the LLM features (document summarisation now; the assistant
     * in Phases 7-8). Optional so the platform boots and everything else works
     * without it — see GroqDocumentSummariser — but required in production
     * below.
     */
    GROQ_API_KEY: optionalString(),

    /**
     * Embeddings (Phase 5). Jina, chosen because it issues durable API keys
     * without a card — Google AI Studio only offered short-lived ephemeral
     * tokens on this account, and a background indexer cannot use those.
     *
     * Optional: the keyword half of hybrid search needs no key, so search
     * works (less well) without one rather than being unavailable.
     */
    JINA_API_KEY: optionalString(),
    JINA_EMBEDDING_MODEL: z.string().min(1).default('jina-embeddings-v3'),

    /**
     * Vector width, and effectively permanent — it is the pgvector column
     * definition, so changing it means a migration plus re-embedding
     * everything. 1024 is the model's native size and sits well under
     * pgvector's 2000-dimension HNSW ceiling; above that the index silently
     * degrades to sequential scans.
     */
    JINA_EMBEDDING_DIMENSIONS: z.coerce.number().int().min(64).max(2000).default(1024),

    /**
     * Minimum cosine similarity for a semantic hit to count.
     *
     * Without a floor the vector branch returns its top-N whatever the
     * distance, so on a small corpus EVERY row is a "top 50 result". Measured
     * against real data: a genuine match scored 0.389 while an unrelated row
     * scored -0.039 — negatively correlated, and still returned. Reciprocal
     * rank fusion then scores adjacent ranks almost identically (1/61 vs
     * 1/62), so the noise arrives looking as confident as the signal.
     *
     * 0.20, chosen by the relevance eval (test/eval/search-relevance.eval.ts):
     * at 0.25 a true paraphrase match ("who gets woken up at night if
     * production breaks" → the on-call rota, cosine 0.209) was cut, giving
     * semantic recall@10 0.98; at 0.20 recall is 1.00 at a cost of 0.75 weak
     * results per unanswerable question (0.38 at 0.25; 1.88 at 0.15). It is
     * EMPIRICAL and corpus-dependent, which is why it is configuration: rerun
     * the eval after changing the embedding model, then raise it if weak
     * matches surface, lower it if real matches go missing.
     */
    SEARCH_MIN_SIMILARITY: z.coerce.number().min(-1).max(1).default(0.2),

    /**
     * Configurable, not hardcoded: Groq's hosted model lineup changes, and a
     * retired model id would otherwise mean a code change to recover from a
     * provider-side deprecation. Check the current list at
     * https://console.groq.com/docs/models before changing it.
     *
     * That deprecation happened: `llama-3.3-70b-versatile`, the original
     * default, was withdrawn in late 2026 and every summary failed with a 404.
     * `gpt-oss-120b` supports JSON mode and tool calling, which the assistant
     * phases need.
     */
    GROQ_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),

    /**
     * Meeting transcription (Phase 6). Groq-hosted Whisper; the turbo variant
     * is several times faster and cheaper than `whisper-large-v3` for a small
     * accuracy cost on difficult audio. Uses GROQ_API_KEY.
     */
    GROQ_TRANSCRIPTION_MODEL: z.string().min(1).default('whisper-large-v3-turbo'),

    /**
     * The ffmpeg binary that normalises and chunks meeting audio before it is
     * sent for transcription. A path rather than a bundled npm binary: the
     * system package gets security updates, and a postinstall download is a
     * supply-chain step nobody reviews.
     */
    FFMPEG_PATH: z.string().min(1).default('ffmpeg'),

    /**
     * The assistant (Phases 7–8). Same Groq key; its own model id because the
     * agents need dependable tool calling, which not every chat model has.
     */
    ASSISTANT_MODEL: z.string().min(1).default('openai/gpt-oss-120b'),

    /**
     * Feature flag for the chat surface (Phase 8). Off, the chat routes answer
     * 404 and nothing else changes — the release gate that proves the standard
     * UI does not depend on the assistant.
     */
    ASSISTANT_ENABLED: boolean(true),

    /**
     * Per-person daily cap on assistant tokens (prompt + completion), across
     * every agent a turn fans out to. A soft warning is not useful to a
     * script; past the cap, chat answers 429 until UTC midnight.
     */
    ASSISTANT_DAILY_TOKEN_LIMIT: z.coerce.number().int().min(1_000).default(500_000),

    /**
     * The internal harness that runs ONE sub-agent against one question
     * (Phase 7). For development and evaluation only; refused in production.
     */
    ASSISTANT_HARNESS_ENABLED: boolean(false),

    /**
     * Per-user / per-IP request budgets (Phase 10; see shared/rate-limit).
     * Off only for load tests that deliberately exceed them.
     */
    RATE_LIMIT_ENABLED: boolean(true),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.ASSISTANT_HARNESS_ENABLED) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ASSISTANT_HARNESS_ENABLED'],
          message: 'The single-agent harness is a development tool and must be off in production',
        });
      }
      if (env.CORS_ALLOWED_ORIGINS.some((origin) => origin.startsWith('http://'))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ALLOWED_ORIGINS'],
          message:
            'Plaintext http:// origins are not allowed in production. The cross-site ' +
            'auth cookie requires SameSite=None; Secure, which browsers only send over HTTPS (§2.5).',
        });
      }
      if (!env.GROQ_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['GROQ_API_KEY'],
          message: 'GROQ_API_KEY is required in production.',
        });
      }
      if (env.AUTH_COOKIE_SAMESITE !== 'none') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['AUTH_COOKIE_SAMESITE'],
          message:
            'Must be "none" in production. The frontend is a separate origin (§2.5), and a ' +
            'lax/strict cookie is simply not sent on cross-site requests — login would appear ' +
            'to succeed and every subsequent refresh would 401.',
        });
      }
      /**
       * A signing secret that ships in a repo or a Dockerfile is a signing
       * secret an attacker can mint tokens with. This catches the common
       * mistake of promoting `.env.example` to production unchanged.
       */
      if (/^(change[-_]?me|secret|dev|test|placeholder)/i.test(env.JWT_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET looks like a placeholder. Generate one: openssl rand -base64 48',
        });
      }
    }

    // Both or neither — a bootstrap email with no password produces an account
    // nobody can log into, and the seed would look like it succeeded.
    const bootstrapFields = [env.BOOTSTRAP_ADMIN_EMAIL, env.BOOTSTRAP_ADMIN_PASSWORD];
    if (bootstrapFields.some(Boolean) && !bootstrapFields.every(Boolean)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BOOTSTRAP_ADMIN_PASSWORD'],
        message: 'BOOTSTRAP_ADMIN_EMAIL and BOOTSTRAP_ADMIN_PASSWORD must be set together.',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

/** Validates and returns typed config, or exits with a readable report. */
export const validateEnv = (raw: Record<string, unknown>): Env => {
  const parsed = envSchema.safeParse(raw);

  if (!parsed.success) {
    const report = parsed.error.issues
      .map((issue) => `  • ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${report}\n`);
  }

  return parsed.data;
};
