import { type UserId } from '../../../shared/kernel';

export interface PasswordCredentialSnapshot {
  readonly identityId: UserId;
  readonly hash: string;
  readonly mustChangePassword: boolean;
  readonly temporaryExpiresAt: Date | null;
  readonly passwordChangedAt: Date;
}

/**
 * Proof of identity by password (§3.5).
 *
 * Holds the hash and the rotation state, and nothing about the person. The
 * entity never sees a plaintext password: hashing happens behind the
 * `PasswordHasher` port, so a plaintext value has no route into the domain
 * layer and therefore no route into a log line or an error message.
 */
export class PasswordCredential {
  private constructor(
    readonly identityId: UserId,
    private _hash: string,
    private _mustChangePassword: boolean,
    private _temporaryExpiresAt: Date | null,
    private _passwordChangedAt: Date,
  ) {}

  get hash(): string {
    return this._hash;
  }

  get mustChangePassword(): boolean {
    return this._mustChangePassword;
  }

  get temporaryExpiresAt(): Date | null {
    return this._temporaryExpiresAt;
  }

  get passwordChangedAt(): Date {
    return this._passwordChangedAt;
  }

  /**
   * A temporary password issued by HR or Admin.
   *
   * Two separate mechanisms, and both are needed: `mustChangePassword` blocks
   * every endpoint until it is rotated, and `temporaryExpiresAt` stops it
   * authenticating at all after the deadline. Without the expiry, a temp
   * password sitting unread in an inbox stays a valid credential forever.
   */
  static issueTemporary(input: {
    identityId: UserId;
    hash: string;
    expiresAt: Date;
    now: Date;
  }): PasswordCredential {
    return new PasswordCredential(input.identityId, input.hash, true, input.expiresAt, input.now);
  }

  static fromSnapshot(snapshot: PasswordCredentialSnapshot): PasswordCredential {
    return new PasswordCredential(
      snapshot.identityId,
      snapshot.hash,
      snapshot.mustChangePassword,
      snapshot.temporaryExpiresAt,
      snapshot.passwordChangedAt,
    );
  }

  /**
   * Expired temporary credentials stop authenticating. Checked at login, so an
   * expired temp password fails the same way a wrong one does — the response
   * must not reveal that the account exists and merely went stale.
   */
  isExpired(now: Date): boolean {
    return this._temporaryExpiresAt !== null && this._temporaryExpiresAt.getTime() <= now.getTime();
  }

  /**
   * Same secret, stronger hash.
   *
   * Distinct from `replaceWith` because the rotation flag must survive: a
   * temporary password that gets rehashed at login is still a temporary
   * password, and clearing `mustChangePassword` here would let the holder skip
   * the forced change entirely.
   */
  restamp(hash: string): void {
    this._hash = hash;
  }

  /** The user chose this one themselves: rotation satisfied, expiry cleared. */
  replaceWith(hash: string, now: Date): void {
    this._hash = hash;
    this._mustChangePassword = false;
    this._temporaryExpiresAt = null;
    this._passwordChangedAt = now;
  }
}
