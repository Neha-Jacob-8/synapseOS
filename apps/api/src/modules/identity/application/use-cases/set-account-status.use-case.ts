import { Injectable } from '@nestjs/common';
import {
  AccessPolicy,
  AuditTrail,
  Clock,
  NotFoundError,
  err,
  ok,
  type AuthenticatedActor,
  type DomainError,
  type Result,
  type UserId,
} from '../../../../shared/kernel';
import { Identity } from '../../domain/identity.entity';
import { IdentityRepository } from '../ports/identity.repository';
import { RevocationService } from '../services/revocation.service';

export interface SetAccountStatusInput {
  readonly actor: AuthenticatedActor;
  readonly targetUserId: UserId;
  readonly active: boolean;
}

/**
 * Activate or deactivate an account.
 *
 * Deactivation is the operation with teeth: it must end access NOW, not at the
 * next token expiry. Marking the row and stopping there is the mistake — the
 * ex-employee's browser keeps working until their access token runs out.
 */
@Injectable()
export class SetAccountStatusUseCase {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly policy: AccessPolicy,
    private readonly revocation: RevocationService,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
  ) {}

  async execute(input: SetAccountStatusInput): Promise<Result<void, DomainError>> {
    const selfCheck = Identity.assertNotSelf(input.actor.userId, input.targetUserId);
    if (selfCheck.isErr()) {
      return err(selfCheck.unwrapErr());
    }

    const target = await this.identities.findById(input.targetUserId);

    /**
     * NOT_FOUND rather than FORBIDDEN when the target is out of scope, for the
     * same reason as workspace reads: distinguishing "exists but you may not
     * touch them" from "no such account" hands out a user directory.
     */
    if (target === null || !this.policy.manageableRoles(input.actor).includes(target.role)) {
      return err(new NotFoundError('Account', 'identity.not_found'));
    }

    const now = this.clock.now();
    const transition = input.active ? target.activate() : target.deactivate(now);
    if (transition.isErr()) {
      return err(transition.unwrapErr());
    }

    await this.identities.save(target);

    if (!input.active) {
      // Sessions AND access tokens. Reactivation deliberately does not restore
      // them — coming back from leave means logging in again.
      await this.revocation.revokeUser(target.id);
    }

    await this.audit.record({
      action: input.active ? 'ACCOUNT_ACTIVATED' : 'ACCOUNT_DEACTIVATED',
      actorUserId: input.actor.userId,
      subjectUserId: target.id,
    });

    return ok(undefined);
  }
}
