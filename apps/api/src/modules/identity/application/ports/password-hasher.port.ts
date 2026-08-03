/**
 * Password hashing port.
 *
 * Behind a port because the algorithm and its cost parameters WILL change —
 * today's Argon2id settings are next year's too-cheap settings. Keeping the
 * choice in one adapter means raising the cost factor touches one file, and
 * `needsRehash` lets existing users migrate transparently on their next login.
 */
export abstract class PasswordHasher {
  abstract hash(plaintext: string): Promise<string>;

  /**
   * Must be constant-time with respect to the secret, and must return false —
   * never throw — for a malformed stored hash.
   */
  abstract verify(hash: string, plaintext: string): Promise<boolean>;

  /** True when `hash` was produced with weaker parameters than current policy. */
  abstract needsRehash(hash: string): boolean;
}

/**
 * Generates the secrets the module hands out: refresh tokens and temporary
 * passwords. A port rather than an inline `randomBytes` call so tests get
 * deterministic values without monkey-patching `node:crypto`.
 */
export abstract class SecretGenerator {
  /** URL-safe, high-entropy. Used as the refresh token. */
  abstract token(): string;

  /**
   * A temporary password a human has to retype from an email or a phone
   * screen. Readability is a real constraint here: an unreadable one gets
   * copied wrong, then reset again, or pasted into a chat message.
   */
  abstract temporaryPassword(): string;
}
