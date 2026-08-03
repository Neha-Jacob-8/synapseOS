import { type Result, type UnauthorizedError } from '../../../../shared/kernel';
import type { Identity } from '../../domain/identity.entity';

/**
 * How a caller proposes to prove who they are.
 *
 * A discriminated union rather than a bag of optional fields, so adding OIDC
 * later is a new member — and every `switch` that does not handle it becomes a
 * compile error instead of a silent fallthrough.
 */
export interface PasswordAttempt {
  readonly method: 'password';
  readonly email: string;
  readonly password: string;
}

export type AuthenticationAttempt = PasswordAttempt;
// Phase: post-10 — | OidcAttempt { method: 'oidc'; issuer: string; code: string }

/**
 * The seam that makes SSO additive (§3.5).
 *
 * Everything downstream of a successful authentication — session issuance,
 * guards, RBAC, every other module — depends on `Identity`, never on how the
 * identity was proven. Adding Okta or Entra means writing one class that
 * implements this and registering it. Nothing else changes.
 */
export abstract class AuthenticationStrategy {
  abstract readonly method: AuthenticationAttempt['method'];

  /**
   * Returns UnauthorizedError for every failure mode — wrong password, unknown
   * email, expired temporary credential, deactivated account — with the same
   * message. Distinguishing them tells an attacker which addresses are real.
   */
  abstract authenticate(
    attempt: AuthenticationAttempt,
  ): Promise<Result<Identity, UnauthorizedError>>;
}
