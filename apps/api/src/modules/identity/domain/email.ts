import { ValidationError, err, ok, type Result } from '../../../shared/kernel';

/**
 * Email address, normalised.
 *
 * Normalisation lives here rather than at the database boundary so that
 * "Priya@Example.com" and "priya@example.com" are the same value everywhere —
 * including in comparisons the database never sees. A unique index alone would
 * only catch the duplicate at INSERT, one layer too late to give a good error.
 *
 * Only the case of the domain and local part is touched. Stripping dots or
 * `+tags` is a Gmail-specific convention, and applying it universally silently
 * merges two genuinely different addresses on other providers.
 */
export class Email {
  private constructor(readonly value: string) {
    Object.freeze(this);
  }

  // Deliberately permissive. Full RFC 5322 validation rejects addresses that
  // work in practice; the real proof an address is valid is that mail to it
  // arrives, which is a Phase 10 concern.
  private static readonly SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

  static create(raw: string): Result<Email, ValidationError> {
    const normalised = raw.trim().toLowerCase();

    if (normalised.length === 0) {
      return err(new ValidationError('Email is required', 'identity.email_required'));
    }
    // 320 = 64-octet local part + '@' + 255-octet domain (RFC 3696 erratum).
    if (normalised.length > 320) {
      return err(new ValidationError('Email is too long', 'identity.email_invalid'));
    }
    if (!Email.SHAPE.test(normalised)) {
      return err(new ValidationError('Email is not a valid address', 'identity.email_invalid'));
    }

    return ok(new Email(normalised));
  }

  equals(other: Email): boolean {
    return this.value === other.value;
  }

  toString(): string {
    return this.value;
  }
}
