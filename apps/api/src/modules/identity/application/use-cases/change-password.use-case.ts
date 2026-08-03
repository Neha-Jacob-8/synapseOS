import { Injectable, Logger } from '@nestjs/common';
import {
  AuditTrail,
  Clock,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  err,
  ok,
  type DomainError,
  type Result,
  type UserId,
} from '../../../../shared/kernel';
import { PasswordPolicy } from '../../domain/password-policy';
import { IdentityRepository, PasswordCredentialRepository } from '../ports/identity.repository';
import { PasswordHasher } from '../ports/password-hasher.port';
import { RevocationService } from '../services/revocation.service';
import { SessionIssuer, type IssuedSession } from '../services/session-issuer.service';

export interface ChangePasswordInput {
  readonly userId: UserId;
  readonly currentPassword: string;
  readonly newPassword: string;
}

/**
 * Self-service password change, and the completion step for a forced rotation.
 *
 * The current password is required even when the change is forced. The user
 * just logged in with the temporary one, so it costs them nothing — and it
 * means an attacker who reaches an unlocked laptop mid-session cannot lock the
 * real owner out of their own account.
 */
@Injectable()
export class ChangePasswordUseCase {
  private readonly logger = new Logger(ChangePasswordUseCase.name);

  constructor(
    private readonly identities: IdentityRepository,
    private readonly credentials: PasswordCredentialRepository,
    private readonly hasher: PasswordHasher,
    private readonly issuer: SessionIssuer,
    private readonly revocation: RevocationService,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
  ) {}

  async execute(input: ChangePasswordInput): Promise<Result<IssuedSession, DomainError>> {
    const identity = await this.identities.findById(input.userId);
    const credential = await this.credentials.findByIdentityId(input.userId);

    if (identity === null || credential === null) {
      return err(new NotFoundError('Account', 'identity.not_found'));
    }

    if (!(await this.hasher.verify(credential.hash, input.currentPassword))) {
      return err(
        new UnauthorizedError('Current password is incorrect', 'identity.invalid_current_password'),
      );
    }

    const policy = PasswordPolicy.validate(input.newPassword);
    if (policy.isErr()) {
      return err(policy.unwrapErr());
    }

    // Reusing the current password would satisfy a forced rotation without
    // actually rotating anything, which is the entire point of the flow.
    if (await this.hasher.verify(credential.hash, input.newPassword)) {
      return err(
        new ValidationError(
          'New password must be different from the current one',
          'identity.password_unchanged',
        ),
      );
    }

    const now = this.clock.now();
    credential.replaceWith(await this.hasher.hash(input.newPassword), now);
    await this.credentials.save(credential);

    /**
     * A first successful password change is what turns a provisioned account
     * into an active one. Doing it here rather than at first login means an
     * account only counts as active once its temporary credential is gone.
     */
    if (identity.status === 'PENDING') {
      identity.activate();
      await this.identities.save(identity);
    }

    /**
     * Every existing session dies, including this one.
     *
     * Changing a password is what a user does after suspecting compromise, so
     * it must eject whoever else is holding a token — and the token the caller
     * just used carries `mustChangePassword: true`, which would otherwise keep
     * them locked in the rotation flow until it expired.
     */
    await this.revocation.revokeUser(identity.id);

    await this.audit
      .record({ action: 'PASSWORD_CHANGED', actorUserId: identity.id, subjectUserId: identity.id })
      .catch((cause: unknown) => {
        // The password is already changed; failing the request now would tell
        // the user it did not work when it did.
        this.logger.error({ err: cause }, 'Failed to record password change audit entry');
      });

    // A fresh pair, so the user stays signed in on this device only.
    return ok(await this.issuer.begin(identity, false));
  }
}
