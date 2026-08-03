import { Injectable } from '@nestjs/common';
import { Clock, type UserId } from '../../../../shared/kernel';
import { SessionRepository } from '../ports/session.repository';
import { AccessTokenDenylist, TokenIssuer } from '../ports/token-issuer.port';
import { RevocationService } from '../services/revocation.service';

export interface LogOutInput {
  readonly userId: UserId;
  readonly sessionFamilyId: string;
  readonly tokenId: string;
  /** Present when the client still holds a refresh cookie. */
  readonly refreshToken?: string | undefined;
  /** True for "sign out of all devices". */
  readonly everywhere?: boolean;
}

/**
 * Logout has to end two things that expire on different clocks: the refresh
 * lineage (a database row) and the access token (self-validating until its TTL
 * runs out). Doing only the first leaves the caller authenticated for up to the
 * access-token lifetime after being told they were signed out.
 *
 * Always succeeds. A logout that returns an error leaves the user staring at a
 * failure with no way forward, and the sensible client reaction — discard the
 * tokens locally — is what we wanted anyway.
 */
@Injectable()
export class LogOutUseCase {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly tokens: TokenIssuer,
    private readonly denylist: AccessTokenDenylist,
    private readonly revocation: RevocationService,
    private readonly clock: Clock,
  ) {}

  async execute(input: LogOutInput): Promise<void> {
    if (input.everywhere === true) {
      await this.revocation.revokeUser(input.userId);
      return;
    }

    await this.revocation.revokeFamily(input.sessionFamilyId);

    /**
     * Also revoke by token id. The family watermark covers this token, but only
     * if its `issuedAt` really precedes the cutoff — and this one extra write
     * removes any dependence on that comparison for the token the caller is
     * holding right now.
     */
    const now = this.clock.now();
    await this.denylist.revokeToken(input.tokenId, new Date(now.getTime() + 60 * 60 * 1000));

    /**
     * A client can hold a refresh cookie from a different lineage than the
     * access token it presented — an interrupted re-login leaves exactly that.
     * Revoking only the token's family would leave that cookie live.
     */
    if (input.refreshToken !== undefined) {
      const session = await this.sessions.findByRefreshTokenHash(
        this.tokens.digestRefreshToken(input.refreshToken),
      );
      if (session !== null && session.familyId !== input.sessionFamilyId) {
        await this.revocation.revokeFamily(session.familyId);
      }
    }
  }
}
