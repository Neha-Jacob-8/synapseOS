import { type AccessTokenClaims, type UserId } from '../../../../shared/kernel';

/**
 * `AccessTokenClaims` lives in the kernel, not here: the HTTP guards need the
 * same shape and must not import this module's internals. See
 * shared/kernel/access-token.ts.
 */

export interface IssuedAccessToken {
  readonly token: string;
  readonly tokenId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

export abstract class TokenIssuer {
  abstract issueAccessToken(
    claims: Omit<AccessTokenClaims, 'tokenId' | 'issuedAt'>,
  ): Promise<IssuedAccessToken>;

  /** Stable one-way digest of a refresh token, for storage. */
  abstract digestRefreshToken(token: string): string;
}

/**
 * Revocation for access tokens.
 *
 * JWTs are self-validating, so an access token stays valid until it expires no
 * matter what the database says. That is the whole reason this exists: without
 * it, a deactivated employee keeps working for the remainder of the token
 * lifetime. Short access-token TTLs bound the exposure; this closes it.
 *
 * The bulk methods revoke by WATERMARK — "every token for this user issued
 * before T" — rather than by enumerating token ids, which we do not store. A
 * flat "this user is revoked" flag would be simpler and wrong: it would also
 * reject the replacement token issued moments later by the very operation that
 * triggered the revocation.
 *
 * Entries carry their own expiry, so the store stays bounded with no sweeper.
 */
export abstract class AccessTokenDenylist {
  /** One specific token. Used when logging out a single device. */
  abstract revokeToken(tokenId: string, notAfter: Date): Promise<void>;

  /**
   * Every token in a session lineage issued strictly before `cutoff`.
   * `notAfter` is when the denylist entry itself may be discarded — it only
   * needs to outlive the longest-lived token it could still reject.
   */
  abstract revokeFamilyBefore(
    sessionFamilyId: string,
    cutoff: Date,
    notAfter: Date,
  ): Promise<void>;

  /** Every token the user holds, across all lineages, issued before `cutoff`. */
  abstract revokeUserBefore(userId: UserId, cutoff: Date, notAfter: Date): Promise<void>;

  abstract isRevoked(
    claims: Pick<AccessTokenClaims, 'tokenId' | 'sessionFamilyId' | 'userId' | 'issuedAt'>,
  ): Promise<boolean>;
}
