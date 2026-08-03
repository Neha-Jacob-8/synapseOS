import {
  ConflictError,
  PreconditionFailedError,
  ValidationError,
  err,
  ok,
  type Result,
  type Role,
  type UserId,
} from '../../../shared/kernel';
import { Email } from './email';

export type AccountStatus = 'PENDING' | 'ACTIVE' | 'DEACTIVATED';

export interface IdentitySnapshot {
  readonly id: UserId;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
  readonly status: AccountStatus;
  readonly createdById: UserId | null;
  readonly deactivatedAt: Date | null;
  readonly createdAt: Date;
}

/**
 * The person (§3.5).
 *
 * Holds no password and knows nothing about how the user proved who they are.
 * That separation is what makes adding SSO a new strategy class rather than a
 * schema change.
 *
 * Status is a state machine, not a boolean, because "created but has never
 * logged in" and "was active and has been revoked" need different handling:
 * the first still has an outstanding temporary password, the second must have
 * every session torn down.
 */
export class Identity {
  private constructor(
    readonly id: UserId,
    readonly email: Email,
    private _displayName: string,
    readonly role: Role,
    private _status: AccountStatus,
    readonly createdById: UserId | null,
    private _deactivatedAt: Date | null,
    readonly createdAt: Date,
  ) {}

  get displayName(): string {
    return this._displayName;
  }

  get status(): AccountStatus {
    return this._status;
  }

  get deactivatedAt(): Date | null {
    return this._deactivatedAt;
  }

  /** Only an ACTIVE account may authenticate or be read as a workspace subject. */
  get isActive(): boolean {
    return this._status === 'ACTIVE';
  }

  /** PENDING accounts can still log in — that first login is what activates them. */
  get canAuthenticate(): boolean {
    return this._status === 'PENDING' || this._status === 'ACTIVE';
  }

  static provision(input: {
    id: UserId;
    email: Email;
    displayName: string;
    role: Role;
    createdById: UserId | null;
    now: Date;
  }): Result<Identity, ValidationError> {
    const displayName = input.displayName.trim();

    if (displayName.length === 0) {
      return err(new ValidationError('Display name is required', 'identity.display_name_required'));
    }
    if (displayName.length > 120) {
      return err(new ValidationError('Display name is too long', 'identity.display_name_invalid'));
    }

    return ok(
      new Identity(
        input.id,
        input.email,
        displayName,
        input.role,
        'PENDING',
        input.createdById,
        null,
        input.now,
      ),
    );
  }

  /** Rehydration from storage. No invariants re-checked — they held on write. */
  static fromSnapshot(snapshot: IdentitySnapshot): Identity {
    return new Identity(
      snapshot.id,
      Email.create(snapshot.email).unwrap(),
      snapshot.displayName,
      snapshot.role,
      snapshot.status,
      snapshot.createdById,
      snapshot.deactivatedAt,
      snapshot.createdAt,
    );
  }

  /**
   * Completing a first login, or an explicit reactivation.
   *
   * Reactivating a DEACTIVATED account is allowed and intentional — people
   * return from leave. It does not restore old sessions: those were revoked at
   * deactivation and stay revoked.
   */
  activate(): Result<void, ConflictError> {
    if (this._status === 'ACTIVE') {
      return err(new ConflictError('Account is already active', 'identity.already_active'));
    }
    this._status = 'ACTIVE';
    this._deactivatedAt = null;
    return ok(undefined);
  }

  deactivate(now: Date): Result<void, ConflictError> {
    if (this._status === 'DEACTIVATED') {
      return err(new ConflictError('Account is already deactivated', 'identity.already_deactivated'));
    }
    this._status = 'DEACTIVATED';
    this._deactivatedAt = now;
    return ok(undefined);
  }

  rename(displayName: string): Result<void, ValidationError> {
    const trimmed = displayName.trim();
    if (trimmed.length === 0 || trimmed.length > 120) {
      return err(new ValidationError('Display name is invalid', 'identity.display_name_invalid'));
    }
    this._displayName = trimmed;
    return ok(undefined);
  }

  /**
   * Guards the one operation nobody may perform on themselves.
   *
   * An Admin deactivating their own account locks the organisation out of
   * Admin capability entirely, and an HR user doing it mid-session leaves a
   * live token belonging to a disabled account. Both are recoverable only from
   * the database.
   */
  static assertNotSelf(
    actorUserId: UserId,
    targetUserId: UserId,
  ): Result<void, PreconditionFailedError> {
    if (actorUserId === targetUserId) {
      return err(
        new PreconditionFailedError(
          'An account cannot change its own activation state',
          'identity.self_lifecycle_change',
        ),
      );
    }
    return ok(undefined);
  }
}
