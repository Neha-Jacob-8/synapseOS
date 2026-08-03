import { Injectable } from '@nestjs/common';
import { UnauthorizedError, err, ok, type Result } from '../../../../shared/kernel';
import type { Identity } from '../../domain/identity.entity';
import { AuthenticationStrategy, type AuthenticationAttempt } from '../ports/authentication-strategy.port';
import { PasswordCredentialRepository } from '../ports/identity.repository';
import { SessionIssuer, type IssuedSession } from '../services/session-issuer.service';

export interface LogInResult {
  readonly identity: Identity;
  readonly session: IssuedSession;
  readonly mustChangePassword: boolean;
}

@Injectable()
export class LogInUseCase {
  constructor(
    private readonly strategy: AuthenticationStrategy,
    private readonly credentials: PasswordCredentialRepository,
    private readonly sessions: SessionIssuer,
  ) {}

  async execute(attempt: AuthenticationAttempt): Promise<Result<LogInResult, UnauthorizedError>> {
    const authenticated = await this.strategy.authenticate(attempt);
    if (authenticated.isErr()) {
      return err(authenticated.unwrapErr());
    }

    const identity = authenticated.unwrap();

    /**
     * A user with an outstanding temporary password DOES get a session — they
     * need one to call the change-password endpoint. The rotation guard is what
     * makes that session useless for anything else, so the flag has to travel
     * with the token.
     */
    const credential = await this.credentials.findByIdentityId(identity.id);
    const mustChangePassword = credential?.mustChangePassword ?? false;

    return ok({
      identity,
      mustChangePassword,
      session: await this.sessions.begin(identity, mustChangePassword),
    });
  }
}
