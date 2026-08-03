import { type Role, type UserId } from '../../../../shared/kernel';
import type { Email } from '../../domain/email';
import type { Identity } from '../../domain/identity.entity';
import type { PasswordCredential } from '../../domain/password-credential.entity';

/**
 * Persistence port for the identity aggregate.
 *
 * Declared here in `application/` rather than in `domain/` on purpose (§2.2):
 * a port is a need the use cases have, not a concept the domain models. The
 * Prisma implementation lives in `infrastructure/` and is the only file in the
 * module that knows this is Postgres.
 */
export abstract class IdentityRepository {
  abstract findById(id: UserId): Promise<Identity | null>;
  abstract findByEmail(email: Email): Promise<Identity | null>;

  /** Roles the caller may enumerate. Used by the account-management screens. */
  abstract listByRoles(roles: readonly Role[]): Promise<readonly Identity[]>;

  /**
   * Creates the account and its initial credential together.
   *
   * One method rather than two calls, because an identity with no credential
   * cannot log in and cannot be repaired through the API — it is a broken row
   * that only a DBA can fix. Making it a single transactional operation means
   * that state is unreachable.
   */
  abstract createWithCredential(
    identity: Identity,
    credential: PasswordCredential,
  ): Promise<void>;

  abstract save(identity: Identity): Promise<void>;
}

export abstract class PasswordCredentialRepository {
  abstract findByIdentityId(identityId: UserId): Promise<PasswordCredential | null>;
  abstract save(credential: PasswordCredential): Promise<void>;
}
