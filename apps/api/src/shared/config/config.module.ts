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

  get<K extends keyof Env>(key: K): Env[K] {
    return this.inner.get(key, { infer: true }) as Env[K];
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
