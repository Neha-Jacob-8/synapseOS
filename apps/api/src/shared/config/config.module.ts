import { Global, Module } from '@nestjs/common';
import { ConfigModule as NestConfigModule, ConfigService } from '@nestjs/config';
import { validateEnv, type Env } from './env.schema';

/**
 * Typed config access.
 *
 * `ConfigService` from @nestjs/config is stringly-typed by default. This wrapper
 * gives call sites `config.get('PORT')` with a real `number` back, and makes an
 * unknown key a compile error.
 */
export class AppConfig {
  constructor(private readonly inner: ConfigService<Env, true>) {}

  /**
   * A blank value is returned as `undefined`, matching what validation decided.
   *
   * `ConfigService.get` falls back to the RAW `process.env` value whenever the
   * validated value is undefined. So `GROQ_API_KEY=` — which the schema
   * correctly turns into "not set" — came back as `''`, every optional
   * integration looked configured, and each job failed with "Invalid API Key"
   * instead of the feature reporting itself unavailable. Required strings are
   * all `min(1)`, so only an unset optional key can arrive here blank.
   */
  get<K extends keyof Env>(key: K): Env[K] {
    const value: unknown = this.inner.get(key, { infer: true });
    return (typeof value === 'string' && value.trim() === '' ? undefined : value) as Env[K];
  }

  get isProduction(): boolean {
    return this.get('NODE_ENV') === 'production';
  }

  get isTest(): boolean {
    return this.get('NODE_ENV') === 'test';
  }
}

@Global()
@Module({
  imports: [
    NestConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      // Validation runs at module init — a bad env stops the process here.
      validate: validateEnv,
      envFilePath: ['.env.local', '.env'],
    }),
  ],
  providers: [
    {
      provide: AppConfig,
      useFactory: (inner: ConfigService<Env, true>) => new AppConfig(inner),
      inject: [ConfigService],
    },
  ],
  exports: [AppConfig],
})
export class ConfigModule {}
