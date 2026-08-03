import { type UserId } from '../../../shared/kernel';

export interface SessionSnapshot {
  readonly id: string;
  readonly identityId: UserId;
  readonly refreshTokenHash: string;
  readonly familyId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly rotatedAt: Date | null;
  readonly revokedAt: Date | null;
}

export type SessionUsability =
  | { readonly usable: true }
  /**
   * REUSED is the interesting one. A token that was already exchanged should
   * never be presented again by an honest client, so seeing it means two
   * parties hold the same token — the original was copied. The caller's job on
   * this outcome is to revoke the entire family, not just this row.
   */
  | { readonly usable: false; readonly reason: 'REUSED' | 'REVOKED' | 'EXPIRED' };

/**
 * A refresh-token lineage. Issued after any successful authentication,
 * whichever strategy proved identity.
 *
 * Refresh tokens ROTATE: every use retires the presented token and issues a
 * successor in the same family. A non-rotating refresh token is a
 * long-lived bearer credential — if it leaks, the theft is undetectable and
 * lasts until expiry. With rotation, the legitimate client's next refresh
 * presents a retired token, which is the signal that something went wrong.
 */
export class Session {
  private constructor(
    readonly id: string,
    readonly identityId: UserId,
    readonly refreshTokenHash: string,
    readonly familyId: string,
    readonly issuedAt: Date,
    readonly expiresAt: Date,
    private _rotatedAt: Date | null,
    private _revokedAt: Date | null,
  ) {}

  get rotatedAt(): Date | null {
    return this._rotatedAt;
  }

  get revokedAt(): Date | null {
    return this._revokedAt;
  }

  /** A fresh login: a new family with no ancestor. */
  static begin(input: {
    id: string;
    identityId: UserId;
    refreshTokenHash: string;
    familyId: string;
    now: Date;
    expiresAt: Date;
  }): Session {
    return new Session(
      input.id,
      input.identityId,
      input.refreshTokenHash,
      input.familyId,
      input.now,
      input.expiresAt,
      null,
      null,
    );
  }

  static fromSnapshot(snapshot: SessionSnapshot): Session {
    return new Session(
      snapshot.id,
      snapshot.identityId,
      snapshot.refreshTokenHash,
      snapshot.familyId,
      snapshot.issuedAt,
      snapshot.expiresAt,
      snapshot.rotatedAt,
      snapshot.revokedAt,
    );
  }

  checkUsable(now: Date): SessionUsability {
    // Order matters: rotation is checked before revocation so that a family
    // revoked BY reuse detection still reports REUSED, not REVOKED. Otherwise
    // the second replay of a stolen token looks like an ordinary logout.
    if (this._rotatedAt !== null) return { usable: false, reason: 'REUSED' };
    if (this._revokedAt !== null) return { usable: false, reason: 'REVOKED' };
    if (this.expiresAt.getTime() <= now.getTime()) return { usable: false, reason: 'EXPIRED' };
    return { usable: true };
  }

  /**
   * Exchange this token for a successor. Returns the new session; this one is
   * marked rotated and must be persisted in the SAME transaction — a successor
   * written without retiring its predecessor leaves two live tokens.
   */
  rotate(input: { id: string; refreshTokenHash: string; now: Date; expiresAt: Date }): Session {
    this._rotatedAt = input.now;
    return new Session(
      input.id,
      this.identityId,
      input.refreshTokenHash,
      this.familyId, // same lineage — this is what makes family revocation work
      input.now,
      input.expiresAt,
      null,
      null,
    );
  }

  revoke(now: Date): void {
    this._revokedAt ??= now;
  }
}
