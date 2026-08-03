import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import {
  UserId,
  ValidationError,
  isUuid,
  type AuthenticatedActor,
} from '../../../../shared/kernel';
import { CurrentActor } from '../../../../shared/auth';
import type { Identity } from '../../domain/identity.entity';
import { CreateAccountUseCase } from '../../application/use-cases/create-account.use-case';
import { ListAccountsUseCase } from '../../application/use-cases/list-accounts.use-case';
import { ResetCredentialUseCase } from '../../application/use-cases/reset-credential.use-case';
import { SetAccountStatusUseCase } from '../../application/use-cases/set-account-status.use-case';
import {
  AccountResponse,
  CreateAccountDto,
  TemporaryCredentialResponse,
} from './dto/account.dto';

/**
 * Account lifecycle (§1.2).
 *
 * Note what is NOT here: a capability decorator on the controller. Who may
 * manage whom depends on the TARGET's role as well as the actor's — Admin
 * manages HR, HR manages employees — and a single static capability cannot
 * express that. The check lives in the use cases, against
 * `AccessPolicy.manageableRoles`, where both halves are in scope.
 */
@ApiTags('accounts')
@ApiBearerAuth('access-token')
@Controller({ path: 'accounts', version: '1' })
export class AccountsController {
  constructor(
    private readonly createAccount: CreateAccountUseCase,
    private readonly listAccounts: ListAccountsUseCase,
    private readonly setStatus: SetAccountStatusUseCase,
    private readonly resetCredential: ResetCredentialUseCase,
  ) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Provision an account',
    description:
      'Admin creates HR accounts; HR creates employee accounts. The temporary password is ' +
      'returned once and never again.',
  })
  @ApiResponse({ status: 201, type: TemporaryCredentialResponse })
  @ApiResponse({ status: 403, description: 'You may not create accounts of that role.' })
  @ApiResponse({ status: 409, description: 'That email is already registered.' })
  async create(
    @CurrentActor() actor: AuthenticatedActor,
    @Body() body: CreateAccountDto,
  ): Promise<TemporaryCredentialResponse> {
    const result = await this.createAccount.execute({
      actor,
      email: body.email,
      displayName: body.displayName,
      role: body.role,
    });

    if (result.isErr()) throw result.unwrapErr();

    const created = result.unwrap();
    return {
      userId: created.userId,
      temporaryPassword: created.temporaryPassword,
      expiresAt: created.temporaryPasswordExpiresAt.toISOString(),
    };
  }

  @Get()
  @ApiOperation({
    summary: 'List the accounts you manage',
    description:
      'Admin sees HR accounts, HR sees employees. This is account METADATA only — reading an ' +
      "employee's workspace content is a separate, audited operation.",
  })
  @ApiResponse({ status: 200, type: AccountResponse, isArray: true })
  async list(@CurrentActor() actor: AuthenticatedActor): Promise<AccountResponse[]> {
    const accounts = await this.listAccounts.execute(actor);
    return accounts.map(toAccountResponse);
  }

  @Post(':userId/activate')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiOperation({
    summary: 'Reactivate an account',
    description: 'Does not restore previously revoked sessions — the user logs in again.',
  })
  @ApiResponse({ status: 204, description: 'Activated.' })
  @ApiResponse({ status: 404, description: 'No such account, or not one you manage.' })
  async activate(
    @CurrentActor() actor: AuthenticatedActor,
    @Param('userId') userId: string,
  ): Promise<void> {
    const result = await this.setStatus.execute({
      actor,
      targetUserId: parseUserId(userId),
      active: true,
    });
    if (result.isErr()) throw result.unwrapErr();
  }

  @Post(':userId/deactivate')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiOperation({
    summary: 'Deactivate an account',
    description:
      'Revokes every session and denylists outstanding access tokens, so access ends ' +
      'immediately rather than at the next token expiry. Data is retained.',
  })
  @ApiResponse({ status: 204, description: 'Deactivated.' })
  @ApiResponse({ status: 412, description: 'An account cannot deactivate itself.' })
  async deactivate(
    @CurrentActor() actor: AuthenticatedActor,
    @Param('userId') userId: string,
  ): Promise<void> {
    const result = await this.setStatus.execute({
      actor,
      targetUserId: parseUserId(userId),
      active: false,
    });
    if (result.isErr()) throw result.unwrapErr();
  }

  @Post(':userId/credential-reset')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'userId', format: 'uuid' })
  @ApiOperation({
    summary: 'Issue a new temporary password',
    description:
      'Ends every live session for that account, so a reset prompted by a suspected ' +
      'compromise ejects whoever is already in.',
  })
  @ApiResponse({ status: 200, type: TemporaryCredentialResponse })
  async reset(
    @CurrentActor() actor: AuthenticatedActor,
    @Param('userId') userId: string,
  ): Promise<TemporaryCredentialResponse> {
    const targetUserId = parseUserId(userId);
    const result = await this.resetCredential.execute({ actor, targetUserId });

    if (result.isErr()) throw result.unwrapErr();

    const reset = result.unwrap();
    return {
      userId: targetUserId,
      temporaryPassword: reset.temporaryPassword,
      expiresAt: reset.expiresAt.toISOString(),
    };
  }
}

const parseUserId = (value: string): UserId => {
  if (!isUuid(value)) {
    throw new ValidationError('userId must be a UUID', 'request.invalid_user_id');
  }
  return UserId(value);
};

const toAccountResponse = (identity: Identity): AccountResponse => ({
  id: identity.id,
  email: identity.email.value,
  displayName: identity.displayName,
  role: identity.role,
  status: identity.status,
  createdAt: identity.createdAt.toISOString(),
  deactivatedAt: identity.deactivatedAt?.toISOString() ?? null,
});
