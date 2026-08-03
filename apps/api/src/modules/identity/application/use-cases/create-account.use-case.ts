import { Injectable } from '@nestjs/common';
import {
  AccessPolicy,
  AuditTrail,
  Clock,
  ConflictError,
  ForbiddenError,
  IdGenerator,
  UserId,
  err,
  ok,
  type AuthenticatedActor,
  type DomainError,
  type Result,
  type Role,
} from '../../../../shared/kernel';
import { Email } from '../../domain/email';
import { Identity } from '../../domain/identity.entity';
import { PasswordCredential } from '../../domain/password-credential.entity';
import { AuthTokenPolicy } from '../auth-token.policy';
import { IdentityRepository } from '../ports/identity.repository';
import { PasswordHasher, SecretGenerator } from '../ports/password-hasher.port';

export interface CreateAccountInput {
  readonly actor: AuthenticatedActor;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
}

export interface CreateAccountResult {
  readonly userId: UserId;
  readonly email: string;
  readonly role: Role;
  /**
   * Returned exactly once, in the response body, and never stored in plaintext.
   * The caller is responsible for delivering it out of band — there is no
   * "resend" that can retrieve it, only a fresh reset.
   */
  readonly temporaryPassword: string;
  readonly temporaryPasswordExpiresAt: Date;
}

/**
 * Provision an account (§1.2).
 *
 * Who may create whom comes from `AccessPolicy.manageableRoles`, not from a
 * comparison of roles. Admin creates HR; HR creates employees; nobody creates
 * an Admin through the API — the first one is seeded, and there is deliberately
 * no endpoint that mints administrative authority.
 */
@Injectable()
export class CreateAccountUseCase {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly hasher: PasswordHasher,
    private readonly secrets: SecretGenerator,
    private readonly policy: AccessPolicy,
    private readonly tokenPolicy: AuthTokenPolicy,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  async execute(input: CreateAccountInput): Promise<Result<CreateAccountResult, DomainError>> {
    if (!this.policy.manageableRoles(input.actor).includes(input.role)) {
      return err(
        new ForbiddenError(
          `You may not create ${input.role} accounts`,
          'identity.role_not_manageable',
          { role: input.role },
        ),
      );
    }

    const email = Email.create(input.email);
    if (email.isErr()) {
      return err(email.unwrapErr());
    }

    /**
     * Checked here for a good error message, and again by a unique index at
     * INSERT. Two concurrent requests can both pass this check; the index is
     * what actually guarantees uniqueness, and the repository translates its
     * violation into the same ConflictError.
     */
    if ((await this.identities.findByEmail(email.unwrap())) !== null) {
      return err(new ConflictError('An account with that email already exists', 'identity.email_taken'));
    }

    const now = this.clock.now();
    const identity = Identity.provision({
      id: UserId(this.ids.uuid()),
      email: email.unwrap(),
      displayName: input.displayName,
      role: input.role,
      createdById: input.actor.userId,
      now,
    });

    if (identity.isErr()) {
      return err(identity.unwrapErr());
    }

    const temporaryPassword = this.secrets.temporaryPassword();
    const expiresAt = new Date(
      now.getTime() + this.tokenPolicy.temporaryPasswordTtlHours * 60 * 60 * 1000,
    );

    const credential = PasswordCredential.issueTemporary({
      identityId: identity.unwrap().id,
      hash: await this.hasher.hash(temporaryPassword),
      expiresAt,
      now,
    });

    await this.identities.createWithCredential(identity.unwrap(), credential);

    await this.audit.record({
      action: 'ACCOUNT_CREATED',
      actorUserId: input.actor.userId,
      subjectUserId: identity.unwrap().id,
      metadata: { role: input.role },
    });

    return ok({
      userId: identity.unwrap().id,
      email: email.unwrap().value,
      role: input.role,
      temporaryPassword,
      temporaryPasswordExpiresAt: expiresAt,
    });
  }
}
