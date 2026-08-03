import { type UserId } from '../../../../shared/kernel';
import type { Session } from '../../domain/session.entity';

export abstract class SessionRepository {
  abstract findByRefreshTokenHash(hash: string): Promise<Session | null>;

  abstract create(session: Session): Promise<void>;

  /**
   * Persist the retired token and its successor atomically.
   *
   * Two separate writes can be interrupted between them, leaving either two
   * live tokens in a family or none. Both outcomes are worse than the refresh
   * simply failing, so this is one transaction.
   */
  abstract rotate(retired: Session, successor: Session): Promise<void>;

  /**
   * Revoke every session in a lineage. Called on reuse detection: once a token
   * has provably leaked, the attacker may hold any descendant of it, so the
   * whole family goes rather than the single row that was replayed.
   */
  abstract revokeFamily(familyId: string, now: Date): Promise<void>;

  /** Called on logout-everywhere and on deactivation. */
  abstract revokeAllForIdentity(identityId: UserId, now: Date): Promise<void>;

  abstract revoke(session: Session): Promise<void>;
}
