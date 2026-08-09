import { Injectable, Logger } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { randomBytes, randomInt } from 'node:crypto';
import { AppConfig } from '../../../shared/config/config.module';
import { PasswordHasher, SecretGenerator } from '../application/ports/password-hasher.port';

/**
 * Argon2id parameters.
 *
 * These follow OWASP's current guidance (19 MiB, 2 iterations, 1 lane) rather
 * than the highest numbers the machine tolerates. Memory cost is the parameter
 * that matters against GPU attacks; iteration count is the cheaper knob and
 * mostly buys latency. Raise `memoryCost` first if these are revisited.
 *
 * Changing any of them does not invalidate existing hashes: the parameters are
 * encoded in the PHC string, and `needsRehash` migrates users transparently on
 * their next login.
 */
interface Argon2Params {
  readonly algorithm: Algorithm;
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

export const PRODUCTION_ARGON2_PARAMS: Argon2Params = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456, // KiB
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * Deliberately weak parameters, for the test environment ONLY.
 *
 * The integration suite onboards several accounts per test — each costing a
 * hash on create, a verify on login, and a verify plus a hash on the forced
 * password change, along with the timing-equalisation decoy. At production
 * cost that is ~19 MiB allocated dozens of times per file, and it was enough
 * to make the suite intermittently drop connections (ECONNRESET, socket hang
 * up) on a loaded machine — a flake that looks like a networking bug.
 *
 * What this trades away is real but narrow: these tests exercise the auth
 * FLOW, not the cost factor. The production parameters above are asserted
 * directly in argon2.password-hasher.spec.ts, so weakening them here cannot
 * weaken them anywhere else.
 */
const TEST_PARAMS: Argon2Params = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 512,
  timeCost: 1,
  parallelism: 1,
} as const;

@Injectable()
export class Argon2PasswordHasher extends PasswordHasher {
  private readonly logger = new Logger(Argon2PasswordHasher.name);
  private readonly params: Argon2Params;

  constructor(config: AppConfig) {
    super();
    this.params = config.isTest ? TEST_PARAMS : PRODUCTION_ARGON2_PARAMS;
  }

  async hash(plaintext: string): Promise<string> {
    return hash(plaintext, this.params);
  }

  async verify(storedHash: string, plaintext: string): Promise<boolean> {
    try {
      return await verify(storedHash, plaintext, this.params);
    } catch (error) {
      /**
       * A malformed stored hash must be a failed login, not a 500. Throwing
       * here would make one corrupt row distinguishable from a wrong password
       * by status code — and would take out the account entirely.
       */
      this.logger.warn({ err: error }, 'Password verification failed on a malformed hash');
      return false;
    }
  }

  /**
   * Hand-rolled because `@node-rs/argon2` exposes no `needsRehash`.
   *
   * The parameters travel inside the PHC string, so the check is a parse and a
   * comparison — no key derivation, and cheap enough to run on every login.
   */
  needsRehash(storedHash: string): boolean {
    const encoded = parsePhc(storedHash);
    if (encoded === null) {
      // Unparseable: it cannot authenticate anyone anyway, and saying "no"
      // avoids a rehash loop on a row we cannot read.
      return false;
    }

    return (
      encoded.algorithm !== 'argon2id' ||
      encoded.memoryCost < this.params.memoryCost ||
      encoded.timeCost < this.params.timeCost ||
      encoded.parallelism !== this.params.parallelism
    );
  }
}

interface PhcParams {
  readonly algorithm: string;
  readonly memoryCost: number;
  readonly timeCost: number;
  readonly parallelism: number;
}

/**
 * Parses `$argon2id$v=19$m=19456,t=2,p=1$<salt>$<tag>`.
 *
 * Only the parameter segment matters here; the salt and tag are left alone.
 * Uses `>=` on cost so that LOWERING the configured cost does not trigger a
 * mass rehash to something weaker.
 */
const parsePhc = (value: string): PhcParams | null => {
  const parts = value.split('$');
  // ['', algorithm, v=..., m=...,t=...,p=..., salt, tag]
  if (parts.length < 6) return null;

  const algorithm = parts[1];
  const params = parts[3];
  if (algorithm === undefined || params === undefined) return null;

  const parsed = new Map<string, number>();
  for (const pair of params.split(',')) {
    const [key, raw] = pair.split('=');
    const numeric = Number(raw);
    if (key === undefined || Number.isNaN(numeric)) return null;
    parsed.set(key, numeric);
  }

  const memoryCost = parsed.get('m');
  const timeCost = parsed.get('t');
  const parallelism = parsed.get('p');
  if (memoryCost === undefined || timeCost === undefined || parallelism === undefined) {
    return null;
  }

  return { algorithm, memoryCost, timeCost, parallelism };
};

@Injectable()
export class CryptoSecretGenerator extends SecretGenerator {
  /**
   * Excludes 0/O/1/l/I. Temporary passwords get read off a screen and retyped,
   * and every ambiguous glyph turns into a support ticket or — worse — a reset
   * request that produces another one.
   */
  private static readonly READABLE = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

  /** 256 bits, base64url. This is the refresh token; it is never displayed. */
  token(): string {
    return randomBytes(32).toString('base64url');
  }

  temporaryPassword(): string {
    /**
     * 16 characters from a 55-symbol alphabet ≈ 92 bits. Comfortably beyond
     * brute force for something that lives at most a few days, and still
     * short enough to retype.
     *
     * `randomInt` rather than `randomBytes(1) % length`: the modulo version
     * biases toward the first 36 characters of the alphabet, because 256 is
     * not a multiple of 55.
     */
    const alphabet = CryptoSecretGenerator.READABLE;
    let password = '';
    for (let index = 0; index < 16; index += 1) {
      password += alphabet[randomInt(alphabet.length)];
    }
    // Grouped for readability when someone reads it aloud or copies it down.
    return `${password.slice(0, 4)}-${password.slice(4, 8)}-${password.slice(8, 12)}-${password.slice(12)}`;
  }
}
