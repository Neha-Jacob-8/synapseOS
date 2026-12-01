import {
  Injectable,
  Logger,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import Redis from 'ioredis';
import { AppConfig } from '../config/config.module';
import { RateLimitedError } from '../kernel';

/**
 * Request budgets (Phase 10). Fixed one-minute windows in Redis — shared by
 * every API replica, unlike an in-process counter.
 *
 *   default — every route, per signed-in user (per IP before sign-in).
 *   login   — per IP AND email: slows password guessing against one account
 *             without letting one office NAT lock everyone out.
 *   session — token refresh, per IP.
 *   model   — routes that call a paid model, per user (§3.4). The assistant
 *             also has a daily token quota; this stops a burst inside it.
 */
export const RATE_LIMITS = {
  default: { limit: 600, windowSeconds: 60 },
  login: { limit: 10, windowSeconds: 60 },
  session: { limit: 60, windowSeconds: 60 },
  model: { limit: 20, windowSeconds: 60 },
} as const;

export type RateLimitBucket = keyof typeof RATE_LIMITS;

const RATE_LIMIT_BUCKET = 'rate-limit:bucket';

/** Put a route in a stricter bucket than `default`. */
export const RateLimit = (bucket: Exclude<RateLimitBucket, 'default'>): MethodDecorator & ClassDecorator =>
  SetMetadata(RATE_LIMIT_BUCKET, bucket);

interface RateLimitedRequest {
  ip?: string;
  actor?: { userId: string };
  body?: { email?: unknown };
}

/**
 * Registered as an APP_GUARD straight after authentication, so a signed-in
 * request is counted against its user rather than its IP.
 *
 * FAILS OPEN. If Redis is unreachable the request proceeds and a warning is
 * logged: the limiter protects capacity, and turning a cache outage into a
 * full API outage would be the larger harm. Authentication does not depend on
 * this guard.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);
  private readonly enabled: boolean;

  constructor(
    private readonly reflector: Reflector,
    private readonly redis: Redis,
    config: AppConfig,
  ) {
    this.enabled = config.get('RATE_LIMIT_ENABLED');
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.enabled || context.getType() !== 'http') return true;

    const bucket =
      this.reflector.getAllAndOverride<RateLimitBucket | undefined>(RATE_LIMIT_BUCKET, [
        context.getHandler(),
        context.getClass(),
      ]) ?? 'default';
    const { limit, windowSeconds } = RATE_LIMITS[bucket];
    const request = context.switchToHttp().getRequest<RateLimitedRequest>();

    const subject = subjectFor(bucket, request);
    const window = Math.floor(Date.now() / (windowSeconds * 1000));
    const key = `ratelimit:${bucket}:${subject}:${window}`;

    let count: number;
    try {
      const results = await this.redis.multi().incr(key).expire(key, windowSeconds + 1).exec();
      count = Number(results?.[0]?.[1] ?? 0);
    } catch (error) {
      this.logger.warn({ err: error, bucket }, 'Rate limiter unavailable; allowing the request');
      return true;
    }

    if (count > limit) {
      const retryAfter = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds);
      context.switchToHttp().getResponse<{ setHeader(name: string, value: string): void }>()
        .setHeader('Retry-After', String(retryAfter));
      throw new RateLimitedError(
        bucket === 'login'
          ? 'Too many sign-in attempts. Wait a minute and try again.'
          : 'Too many requests. Slow down and try again shortly.',
        `rate_limited.${bucket}`,
        { retryAfterSeconds: retryAfter },
      );
    }
    return true;
  }
}

const subjectFor = (bucket: RateLimitBucket, request: RateLimitedRequest): string => {
  const ip = request.ip ?? 'unknown';
  if (bucket === 'login') {
    const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
    return `${ip}|${email}`;
  }
  return request.actor?.userId ?? `ip:${ip}`;
};
