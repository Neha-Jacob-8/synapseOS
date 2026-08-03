import { Injectable } from '@nestjs/common';
import { Clock, UnauthorizedError, err, ok, type Result } from '../../../../shared/kernel';
import { Email } from '../../domain/email';
import type { Identity } from '../../domain/identity.entity';
import {
  AuthenticationStrategy,
  type AuthenticationAttempt,
} from '../ports/authentication-strategy.port';
import { PasswordHasher } from '../ports/password-hasher.port';
import {
  IdentityRepository,
  PasswordCredentialRepository,
} from '../ports/identity.repository';

/**
 * Password authentication (§3.5).
 *
 * Two properties are load-bearing and easy to lose in a refactor:
 *
 *  1. EVERY failure returns the same error. Wrong password, unknown address,
 *     expired temporary credential, deactivated account — one message, one
 *     code. Anything more specific turns the login endpoint into an account
 *     enumeration oracle.
 *
 *  2. A verify runs even when the account does not exist. Argon2id takes tens
 *     of milliseconds; skipping it on an unknown email makes that response
 *     measurably faster, and the timing difference is the same oracle by
 *     another route.
 */
@Injectable()
export class PasswordStrategy extends AuthenticationStrategy {
  readonly method = 'password' as const;

  /**
   * A real Argon2id hash of a value nobody knows, computed once at boot. Used
   * to burn the same CPU time on a miss as on a hit.
   */
  private decoyHash: Promise<string> | null = null;

  constructor(
    private readonly identities: IdentityRepository,
    private readonly credentials: PasswordCredentialRepository,
    private readonly hasher: PasswordHasher,
    private readonly clock: Clock,
  ) {
    super();
  }

  async authenticate(
    attempt: AuthenticationAttempt,
  ): Promise<Result<Identity, UnauthorizedError>> {
    const rejected = (): Result<Identity, UnauthorizedError> =>
      err(new UnauthorizedError('Invalid email or password', 'auth.invalid_credentials'));

    const email = Email.create(attempt.email);
    if (email.isErr()) {
      await this.burnTime(attempt.password);
      return rejected();
    }

    const identity = await this.identities.findByEmail(email.unwrap());
    if (identity === null) {
      await this.burnTime(attempt.password);
      return rejected();
    }

    const credential = await this.credentials.findByIdentityId(identity.id);
    if (credential === null) {
      await this.burnTime(attempt.password);
      return rejected();
    }

    // Always verify before checking account state, so a deactivated account and
    // a wrong password cost the same.
    const matches = await this.hasher.verify(credential.hash, attempt.password);

    if (!matches) return rejected();
    if (!identity.canAuthenticate) return rejected();
    if (credential.isExpired(this.clock.now())) return rejected();

    /**
     * Transparent rehash. When the cost parameters are raised, existing users
     * are migrated on their next successful login rather than by a bulk job
     * that cannot work — the plaintext only exists at this moment.
     */
    if (this.hasher.needsRehash(credential.hash)) {
      credential.restamp(await this.hasher.hash(attempt.password));
      await this.credentials.save(credential);
    }

    return ok(identity);
  }

  /**
   * Constant-ish work on the failure path. Not perfect — nothing short of a
   * fixed-duration response is — but it removes the order-of-magnitude
   * difference between "no such user" and "wrong password".
   */
  private async burnTime(plaintext: string): Promise<void> {
    this.decoyHash ??= this.hasher.hash(`decoy:${Math.random()}`);
    await this.hasher.verify(await this.decoyHash, plaintext);
  }
}
