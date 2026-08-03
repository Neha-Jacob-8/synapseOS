import type { Role } from './authority';
import type { UserId } from './identifiers';

/**
 * What a verified access token asserts.
 *
 * In the kernel because it is the contract BETWEEN two parts of the system
 * that must not import each other: the identity module mints these, and the
 * HTTP guards in `shared/auth` consume them. Putting it in either one would
 * make the other depend on it.
 */
export interface AccessTokenClaims {
  readonly userId: UserId;
  readonly role: Role;
  /** Token id — the handle used to revoke this one token before it expires. */
  readonly tokenId: string;
  /** Session lineage, so logout and reuse detection can revoke by family. */
  readonly sessionFamilyId: string;
  readonly mustChangePassword: boolean;
  /**
   * Issue time at MILLISECOND precision, carried as a custom claim rather than
   * read from the standard `iat`.
   *
   * `iat` is seconds. Revocation works by watermark — "everything issued
   * before T" — and revoking then immediately issuing a replacement happens
   * well inside one second. At second granularity the replacement ties with
   * the cutoff and the user is logged out by their own password change.
   */
  readonly issuedAt: Date;
}

/**
 * Verification port. Implemented in the identity module; consumed by the
 * authentication guard.
 */
export abstract class AccessTokenVerifier {
  /**
   * Returns null for every rejection — bad signature, expired, malformed,
   * wrong issuer. The guard turns that into one 401; distinguishing the causes
   * to a caller tells an attacker which part of a forged token to fix.
   */
  abstract verify(token: string): Promise<AccessTokenClaims | null>;
}
