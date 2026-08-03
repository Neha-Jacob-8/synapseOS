import { Injectable } from '@nestjs/common';
import { AccessPolicy, type AuthenticatedActor } from '../../../../shared/kernel';
import type { Identity } from '../../domain/identity.entity';
import { IdentityRepository } from '../ports/identity.repository';

/**
 * The account-management list.
 *
 * Scoped by `manageableRoles`, so an Admin sees HR accounts and HR sees
 * employees — neither sees the other's set, and an employee sees nothing. Note
 * this is an ACCOUNT listing (name, email, role, status), not workspace
 * content: HR reading an employee's tasks is a different operation, gated by
 * `WorkspaceScope` and audited.
 */
@Injectable()
export class ListAccountsUseCase {
  constructor(
    private readonly identities: IdentityRepository,
    private readonly policy: AccessPolicy,
  ) {}

  async execute(actor: AuthenticatedActor): Promise<readonly Identity[]> {
    const roles = this.policy.manageableRoles(actor);
    // No manageable roles means no listing at all — not "list everything".
    if (roles.length === 0) return [];
    return this.identities.listByRoles(roles);
  }
}
