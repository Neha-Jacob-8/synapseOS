import { Algorithm } from '@node-rs/argon2';
import { describe, expect, it } from 'vitest';
import { PRODUCTION_ARGON2_PARAMS } from './argon2.password-hasher';

/**
 * The integration suite runs with deliberately weak Argon2 parameters so it is
 * not spending seconds per test on key derivation. That is only acceptable
 * while the REAL parameters are pinned somewhere a weakening cannot slip
 * through unnoticed. This is that somewhere.
 */
describe('production Argon2 parameters', () => {
  it('uses Argon2id', () => {
    // Argon2i resists side channels, Argon2d resists GPUs; id is the hybrid
    // and the only one appropriate for password storage.
    expect(PRODUCTION_ARGON2_PARAMS.algorithm).toBe(Algorithm.Argon2id);
  });

  it('meets OWASP\'s minimum memory cost', () => {
    // Memory is the parameter that actually costs an attacker with GPUs.
    // 19 MiB is the current OWASP floor for the m=19456, t=2, p=1 profile.
    expect(PRODUCTION_ARGON2_PARAMS.memoryCost).toBeGreaterThanOrEqual(19_456);
  });

  it('runs at least two iterations', () => {
    expect(PRODUCTION_ARGON2_PARAMS.timeCost).toBeGreaterThanOrEqual(2);
  });
});
