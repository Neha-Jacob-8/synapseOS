import { ConfigService } from '@nestjs/config';
import { afterEach, describe, expect, it } from 'vitest';
import { AppConfig } from './config.module';
import type { Env } from './env.schema';

/**
 * Built the way ConfigModule builds it after validation: validated values in
 * internal config, raw values still in process.env — which is where the
 * blank-key fallback came from.
 */
const configWith = (validated: Partial<Env>): AppConfig =>
  new AppConfig(new ConfigService<Env, true>({ _PROCESS_ENV_VALIDATED: validated } as never));

describe('AppConfig', () => {
  const original = process.env['GROQ_API_KEY'];

  afterEach(() => {
    if (original === undefined) delete process.env['GROQ_API_KEY'];
    else process.env['GROQ_API_KEY'] = original;
  });

  it('treats an optional key left blank in .env as unset', () => {
    process.env['GROQ_API_KEY'] = '';
    expect(configWith({}).get('GROQ_API_KEY')).toBeUndefined();
  });

  it('returns validated values unchanged', () => {
    const config = configWith({ GROQ_API_KEY: 'gsk_live', PORT: 3000 });
    expect(config.get('GROQ_API_KEY')).toBe('gsk_live');
    expect(config.get('PORT')).toBe(3000);
  });
});
