import { ValidationError, err, ok, type Result } from '../../../shared/kernel';

/**
 * Password strength rules.
 *
 * Deliberately length-first and composition-light, following NIST SP 800-63B:
 * mandatory symbol/digit/case classes push people toward `Password1!` and
 * toward writing it down, which costs more entropy than the rule adds. Length
 * and a blocklist of obvious choices do the real work.
 *
 * No maximum below 128 and no character restrictions — a rejected passphrase
 * or a stripped character is a support ticket, and the hash is fixed-width
 * regardless of input length.
 */
export class PasswordPolicy {
  static readonly MIN_LENGTH = 12;
  static readonly MAX_LENGTH = 128;

  /**
   * Not a serious blocklist — a real deployment should check against a
   * breached-password corpus (Phase 10). This catches the handful of choices
   * that show up when someone is annoyed by the length requirement.
   */
  private static readonly OBVIOUS = [
    'password',
    'passphrase',
    'qwerty',
    'letmein',
    'welcome',
    'changeme',
    'synapseos',
    '123456',
  ];

  static validate(plaintext: string): Result<void, ValidationError> {
    if (plaintext.length < PasswordPolicy.MIN_LENGTH) {
      return err(
        new ValidationError(
          `Password must be at least ${PasswordPolicy.MIN_LENGTH} characters`,
          'identity.password_too_short',
        ),
      );
    }
    if (plaintext.length > PasswordPolicy.MAX_LENGTH) {
      return err(
        new ValidationError(
          `Password must be at most ${PasswordPolicy.MAX_LENGTH} characters`,
          'identity.password_too_long',
        ),
      );
    }

    const folded = plaintext.toLowerCase();
    if (PasswordPolicy.OBVIOUS.some((entry) => folded.includes(entry))) {
      return err(
        new ValidationError(
          'Password contains a commonly guessed word',
          'identity.password_too_common',
        ),
      );
    }

    // A password made of one repeated character passes the length check while
    // carrying almost no entropy.
    if (new Set(plaintext).size < 5) {
      return err(
        new ValidationError(
          'Password does not contain enough distinct characters',
          'identity.password_too_uniform',
        ),
      );
    }

    return ok(undefined);
  }
}
