import { Injectable } from '@nestjs/common';
import {
  AccessPolicy,
  AuditTrail,
  Clock,
  ForbiddenError,
  NotFoundError,
  err,
  ok,
  type AuthenticatedActor,
  type DomainError,
  type Result,
  type UserId,
} from '../../../../shared/kernel';
import { PasswordCredential } from '../../domain/password-credential.entity';
import { AuthTokenPolicy } from '../auth-token.policy';
import { IdentityRepository, PasswordCredentialRepository } from '../ports/identity.repository';
import { PasswordHasher, SecretGenerator } from '../ports/password-hasher.port';
import { RevocationService } from '../services/revocation.service';

export interface ResetCredentialInput {
  readonly actor: AuthenticatedActor;
  readonly targetUserId: UserId;
}

export interface ResetCredentialResult {
  readonly temporaryPassword: string;
  readonly expiresAt: Date;
}

/**
 * Issue a new temporary password for someone else's account.
 *
 * Two independent checks, and both are needed: the CAPABILITY says the actor
 * may reset passwords at all, and `manageableRoles` says whose. Without the
 * second, any capability holder could reset any account — including the one
 * that would let them take over an Admin.
 */
@Injectable()
export class ResetCredentialUseCase {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly credentials: PasswordCredentialRepository,
    private readonly hasher: PasswordHasher,
    private readonly secrets: SecretGenerator,
    private readonly policy: AccessPolicy,
    private readonly tokenPolicy: AuthTokenPolicy,
    private readonly revocation: RevocationService,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
  ) {}

  async execute(input: ResetCredentialInput): Promise<Result<ResetCredentialResult, DomainError>> {
    if (!this.policy.can(input.actor, 'account_credential:reset')) {
      return err(new ForbiddenError('You may not reset credentials', 'identity.reset_forbidden'));
    }

    const target = await this.identities.findById(input.targetUserId);
    if (target === null || !this.policy.manageableRoles(input.actor).includes(target.role)) {
      return err(new NotFoundError('Account', 'identity.not_found'));
    }

    const now = this.clock.now();
    const temporaryPassword = this.secrets.temporaryPassword();
    const expiresAt = new Date(
      now.getTime() + this.tokenPolicy.temporaryPasswordTtlHours * 60 * 60 * 1000,
    );

    const credential = PasswordCredential.issueTemporary({
      identityId: target.id,
      hash: await this.hasher.hash(temporaryPassword),
      expiresAt,
      now,
    });

    await this.credentials.save(credential);

    /**
     * A reset is what you do when an account may be compromised, so it ends
     * every live session. Leaving them alive would mean the attacker keeps
     * their session while the legitimate user is the one made to re-authenticate.
     */
    await this.revocation.revokeUser(target.id);

    await this.audit.record({
      action: 'CREDENTIAL_RESET',
      actorUserId: input.actor.userId,
      subjectUserId: target.id,
    });

    return ok({ temporaryPassword, expiresAt });
  }
}
