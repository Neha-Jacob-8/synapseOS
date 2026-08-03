import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { type AccessTokenClaims, type UserId } from '../../../shared/kernel';
import { AccessTokenDenylist } from '../application/ports/token-issuer.port';

/**
 * Redis-backed revocation (Phase 1).
 *
 * Redis rather than Postgres because this is checked on EVERY authenticated
 * request. A database round trip per request to a table that is almost always
 * empty is the wrong shape; an in-memory keyspace with native TTLs is the
 * right one, and losing the store on a restart degrades to "revocations
 * younger than the access-token TTL are forgotten" — bounded, and the session
 * rows in Postgres still block the refresh that would extend them.
 */
@Injectable()
export class RedisAccessTokenDenylist extends AccessTokenDenylist implements OnModuleDestroy {
  private readonly logger = new Logger(RedisAccessTokenDenylist.name);

  constructor(private readonly redis: Redis) {
    super();
  }

  async revokeToken(tokenId: string, notAfter: Date): Promise<void> {
    await this.set(`denylist:token:${tokenId}`, '1', notAfter);
  }

  async revokeFamilyBefore(
    sessionFamilyId: string,
    cutoff: Date,
    notAfter: Date,
  ): Promise<void> {
    await this.setWatermark(`denylist:family:${sessionFamilyId}`, cutoff, notAfter);
  }

  async revokeUserBefore(userId: UserId, cutoff: Date, notAfter: Date): Promise<void> {
    await this.setWatermark(`denylist:user:${userId}`, cutoff, notAfter);
  }

  async isRevoked(
    claims: Pick<AccessTokenClaims, 'tokenId' | 'sessionFamilyId' | 'userId' | 'issuedAt'>,
  ): Promise<boolean> {
    // One round trip for all three checks. This runs on every authenticated
    // request, so three sequential GETs would be three times the latency for
    // no reason.
    const [token, family, user] = await this.redis.mget(
      `denylist:token:${claims.tokenId}`,
      `denylist:family:${claims.sessionFamilyId}`,
      `denylist:user:${claims.userId}`,
    );

    if (token !== null && token !== undefined) return true;

    const issuedAtMs = claims.issuedAt.getTime();
    // Strictly less than: a token issued AT the cutoff is the replacement
    // minted by the operation that set it, and must survive.
    return this.isBefore(family ?? null, issuedAtMs) || this.isBefore(user ?? null, issuedAtMs);
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.quit();
  }

  private isBefore(watermark: string | null, issuedAtMs: number): boolean {
    if (watermark === null) return false;
    const cutoff = Number(watermark);
    if (Number.isNaN(cutoff)) {
      // Corrupt value. Fail CLOSED — a revocation we cannot read is treated as
      // still in force, because the alternative is honouring a token we were
      // told to reject.
      this.logger.error({ watermark }, 'Unparseable denylist watermark; denying the token');
      return true;
    }
    return issuedAtMs < cutoff;
  }

  /**
   * Keeps the BROADEST cutoff, i.e. the latest one.
   *
   * A watermark revokes everything issued before it, so a later cutoff revokes
   * strictly more. Overwriting unconditionally would let a revocation with an
   * older timestamp — a retry, or a request that queued behind another —
   * quietly un-revoke tokens a previous call had already rejected.
   *
   * Read-then-write is not atomic, so two simultaneous revocations can race
   * and leave the earlier cutoff. The consequence is bounded: both callers
   * also revoked the session rows in Postgres, so the affected tokens still
   * expire on their own TTL and cannot be refreshed.
   */
  private async setWatermark(key: string, cutoff: Date, notAfter: Date): Promise<void> {
    const previous = await this.redis.get(key);
    const effective =
      previous === null || Number.isNaN(Number(previous))
        ? cutoff.getTime()
        : Math.max(Number(previous), cutoff.getTime());

    await this.set(key, String(effective), notAfter);
  }

  private async set(key: string, value: string, notAfter: Date): Promise<void> {
    const ttlMs = notAfter.getTime() - Date.now();
    if (ttlMs <= 0) return;
    await this.redis.set(key, value, 'PX', Math.ceil(ttlMs));
  }
}
