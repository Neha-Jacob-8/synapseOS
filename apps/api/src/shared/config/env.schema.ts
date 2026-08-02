import { z } from 'zod';

/**
 * Environment schema — validated once at boot, never read via `process.env`
 * anywhere else (IMPLEMENTATION_PLAN.md Phase 0).
 *
 * The point is fail-fast: a missing DATABASE_URL should stop the process on
 * startup with a clear message, not surface as a confusing runtime error on the
 * first request an hour later.
 */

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

    // Object storage (S3-compatible; MinIO locally).
    STORAGE_ENDPOINT: z.string().url(),
    STORAGE_REGION: z.string().default('us-east-1'),
    STORAGE_ACCESS_KEY_ID: z.string().min(1),
    STORAGE_SECRET_ACCESS_KEY: z.string().min(1),
    STORAGE_BUCKET_DOCUMENTS: z.string().min(1).default('synapseos-documents'),
    STORAGE_BUCKET_AUDIO: z.string().min(1).default('synapseos-audio'),
    STORAGE_FORCE_PATH_STYLE: z.coerce.boolean().default(true),

    /**
     * CORS allowlist. Required from Phase 0 because the frontend is built
     * externally in AI Studio and is therefore always cross-origin (§2.5).
     * Comma-separated exact origins — no wildcards, since the auth design
     * needs `credentials: 'include'` and `Access-Control-Allow-Origin: *`
     * is invalid with credentials.
     */
    CORS_ALLOWED_ORIGINS: z.string().default('http://localhost:5173').transform(csv),

    // Anthropic — not used until Phase 4, optional so Phase 0 boots without it.
    ANTHROPIC_API_KEY: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production') {
      if (env.CORS_ALLOWED_ORIGINS.some((origin) => origin.startsWith('http://'))) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['CORS_ALLOWED_ORIGINS'],
          message:
            'Plaintext http:// origins are not allowed in production. The cross-site ' +
            'auth cookie requires SameSite=None; Secure, which browsers only send over HTTPS (§2.5).',
        });
      }
      if (!env.ANTHROPIC_API_KEY) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['ANTHROPIC_API_KEY'],
          message: 'ANTHROPIC_API_KEY is required in production.',
        });
      }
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
