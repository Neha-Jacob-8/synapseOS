import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash } from 'node:crypto';
import {
  AccessTokenVerifier,
  IdGenerator,
  UserId,
  isRole,
  isUuid,
  type AccessTokenClaims,
} from '../../../shared/kernel';
import { AuthTokenPolicy } from '../application/auth-token.policy';
import {
  AccessTokenDenylist,
  TokenIssuer,
  type IssuedAccessToken,
} from '../application/ports/token-issuer.port';

const ISSUER = 'synapseos';
const AUDIENCE = 'synapseos-api';

/** Wire shape. Short names keep the token small; it travels on every request. */
interface JwtPayload {
  sub: string;
  role: string;
  /** JWT id — the standard claim, used as our `tokenId`. */
  jti: string;
  /** Session family. */
  sfi: string;
  /** Must-change-password flag. */
  mcp: boolean;
  /** Issued-at in milliseconds. See the note on `AccessTokenClaims.issuedAt`. */
  ims: number;
}

@Injectable()
export class JwtTokenIssuer extends TokenIssuer {
  constructor(
    private readonly jwt: JwtService,
    private readonly policy: AuthTokenPolicy,
    private readonly ids: IdGenerator,
  ) {
    super();
  }

  async issueAccessToken(
    claims: Omit<AccessTokenClaims, 'tokenId' | 'issuedAt'>,
  ): Promise<IssuedAccessToken> {
    const tokenId = this.ids.uuid();
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + this.policy.accessTokenTtlSeconds * 1000);

    const payload: JwtPayload = {
      sub: claims.userId,
      role: claims.role,
      jti: tokenId,
      sfi: claims.sessionFamilyId,
      mcp: claims.mustChangePassword,
      ims: issuedAt.getTime(),
    };

    const token = await this.jwt.signAsync(payload, {
      issuer: ISSUER,
      audience: AUDIENCE,
      expiresIn: this.policy.accessTokenTtlSeconds,
    });

    return { token, tokenId, issuedAt, expiresAt };
  }

  /**
   * SHA-256, not Argon2.
   *
   * Refresh tokens are 256 bits of CSPRNG output, so there is no dictionary to
   * attack and no work factor worth paying — and this runs on the lookup path
   * of every refresh, where a deliberately slow hash would be a self-inflicted
   * rate limit. The reason to hash at all is that a leaked database dump must
   * not contain usable tokens.
   */
  digestRefreshToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }
}

/**
 * Signature verification AND revocation, behind one call.
 *
 * Splitting them would mean every guard has to remember to do both, and the
 * one that forgets keeps honouring tokens belonging to deactivated accounts.
 * "Verified" here means "currently valid", which is the only question a caller
 * actually has.
 */
@Injectable()
export class JwtAccessTokenVerifier extends AccessTokenVerifier {
  private readonly logger = new Logger(JwtAccessTokenVerifier.name);

  constructor(
    private readonly jwt: JwtService,
    private readonly denylist: AccessTokenDenylist,
  ) {
    super();
  }

  async verify(token: string): Promise<AccessTokenClaims | null> {
    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(token, {
        issuer: ISSUER,
        audience: AUDIENCE,
        // Explicit: without this, a token signed with `alg: none` — or with a
        // different algorithm entirely — can be accepted by some verifiers.
        algorithms: ['HS256'],
      });
    } catch {
      // Expired, tampered, wrong audience: all one 401 to the caller.
      return null;
    }

    /**
     * A valid signature proves the token came from us; it does not prove the
     * payload has the shape this version of the code expects. A token minted
     * before a claim was added is correctly signed and structurally wrong.
     */
    if (
      typeof payload.sub !== 'string' ||
      typeof payload.jti !== 'string' ||
      typeof payload.sfi !== 'string' ||
      typeof payload.ims !== 'number' ||
      !isUuid(payload.sub) ||
      !isRole(payload.role)
    ) {
      this.logger.warn('Rejected a correctly signed token with an unexpected claim set');
      return null;
    }

    const claims: AccessTokenClaims = {
      userId: UserId(payload.sub),
      role: payload.role,
      tokenId: payload.jti,
      sessionFamilyId: payload.sfi,
      mustChangePassword: payload.mcp === true,
      issuedAt: new Date(payload.ims),
    };

    // Logged out, password changed, account deactivated, or the session family
    // was torn down by refresh-token reuse detection.
    if (await this.denylist.isRevoked(claims)) {
      return null;
    }

    return claims;
  }
}
