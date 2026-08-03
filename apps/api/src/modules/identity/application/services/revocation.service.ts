import { Injectable } from '@nestjs/common';
import { Clock, type UserId } from '../../../../shared/kernel';
import { AuthTokenPolicy } from '../auth-token.policy';
import { SessionRepository } from '../ports/session.repository';
import { AccessTokenDenylist } from '../ports/token-issuer.port';

/**
 * Ending sessions correctly means touching two stores, and getting only one of
 * them is the classic revocation bug: session rows stop future refreshes while
 * the access tokens already issued keep working until they expire.
 *
 * Every path that ends a session — logout, deactivation, password change,
 * refresh-token reuse — goes through here, so none of them can forget half of
 * it.
 */
@Injectable()
export class RevocationService {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly denylist: AccessTokenDenylist,
    private readonly policy: AuthTokenPolicy,
    private readonly clock: Clock,
  ) {}

  /** Ends one lineage: a single login on a single device. */
  async revokeFamily(sessionFamilyId: string): Promise<void> {
    const now = this.clock.now();
    await this.sessions.revokeFamily(sessionFamilyId, now);
    await this.denylist.revokeFamilyBefore(sessionFamilyId, now, this.horizon(now));
  }

  /**
   * Ends every session the user has anywhere.
   *
   * The cutoff is `now`, so a replacement token issued after this call
   * survives — that is what lets a password change sign the user out
   * everywhere while keeping them signed in on the device they used.
   */
  async revokeUser(userId: UserId): Promise<void> {
    const now = this.clock.now();
    await this.sessions.revokeAllForIdentity(userId, now);
    await this.denylist.revokeUserBefore(userId, now, this.horizon(now));
  }

  /**
   * How long a denylist entry must survive: long enough to outlast any access
   * token that could still be presented. Derived from the configured TTL plus
   * a margin for clock skew between the API and whatever issued the token,
   * rather than a round number that silently becomes wrong when the TTL
   * changes.
   */
  private horizon(now: Date): Date {
    const skewMs = 5 * 60 * 1000;
    return new Date(now.getTime() + this.policy.accessTokenTtlSeconds * 1000 + skewMs);
  }
}
