import { RateLimitGuard } from '../../shared/rate-limit/rate-limit';
import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { APP_GUARD } from '@nestjs/core';
import Redis from 'ioredis';
import {
  AccessPolicy,
  AccessTokenVerifier,
  Clock,
  IdGenerator,
  RandomIdGenerator,
  SubjectDirectory,
  SystemClock,
} from '../../shared/kernel';
import {
  AuthenticatedGuard,
  CapabilityGuard,
  PasswordRotationGuard,
  WorkspaceScopeGuard,
} from '../../shared/auth';
import { AppConfig, ConfigModule } from '../../shared/config/config.module';
import { AuthTokenPolicy } from './application/auth-token.policy';
import {
  IdentityRepository,
  PasswordCredentialRepository,
} from './application/ports/identity.repository';
import { PasswordHasher, SecretGenerator } from './application/ports/password-hasher.port';
import { SessionRepository } from './application/ports/session.repository';
import { AccessTokenDenylist, TokenIssuer } from './application/ports/token-issuer.port';
import { AuthenticationStrategy } from './application/ports/authentication-strategy.port';
import { PasswordStrategy } from './application/strategies/password.strategy';
import { RevocationService } from './application/services/revocation.service';
import { SessionIssuer } from './application/services/session-issuer.service';
import { ChangePasswordUseCase } from './application/use-cases/change-password.use-case';
import { CreateAccountUseCase } from './application/use-cases/create-account.use-case';
import { ListAccountsUseCase } from './application/use-cases/list-accounts.use-case';
import { LogInUseCase } from './application/use-cases/log-in.use-case';
import { LogOutUseCase } from './application/use-cases/log-out.use-case';
import { RefreshSessionUseCase } from './application/use-cases/refresh-session.use-case';
import { ResetCredentialUseCase } from './application/use-cases/reset-credential.use-case';
import { SetAccountStatusUseCase } from './application/use-cases/set-account-status.use-case';
import { Argon2PasswordHasher, CryptoSecretGenerator } from './infrastructure/argon2.password-hasher';
import { JwtAccessTokenVerifier, JwtTokenIssuer } from './infrastructure/jwt.token-issuer';
import {
  PrismaIdentityRepository,
  PrismaPasswordCredentialRepository,
  PrismaSubjectDirectory,
} from './infrastructure/prisma-identity.repository';
import { PrismaSessionRepository } from './infrastructure/prisma-session.repository';
import { RedisAccessTokenDenylist } from './infrastructure/redis.access-token-denylist';
import { AccountsController } from './interface/http/accounts.controller';
import { AuthController } from './interface/http/auth.controller';
import { RefreshCookie } from './interface/http/refresh-cookie';

/**
 * Identity & Access (Phase 1).
 *
 * `@Global` because it binds the kernel ports that every later module depends
 * on — `AccessPolicy`, `SubjectDirectory`, `AccessTokenVerifier`, `Clock`. Those
 * are consumed through kernel abstractions, so a module using them does not
 * import this one; it just needs the bindings to exist.
 *
 * The four global guards are registered here, and their ORDER is significant.
 * Nest runs `APP_GUARD` providers in declaration order:
 *
 *   1. AuthenticatedGuard    — who are you? (also checks revocation)
 *   2. PasswordRotationGuard — is your password overdue?
 *   3. CapabilityGuard       — may you perform this administrative action?
 *   4. WorkspaceScopeGuard   — whose data may you read? (writes the audit entry)
 *
 * Scope resolution must come last: it can write an audit entry, and recording
 * an elevated access grant for a request that was about to be rejected as
 * unauthenticated would put noise in the one log that has to stay trustworthy.
 */
@Global()
@Module({
  imports: [
    ConfigModule,
    JwtModule.registerAsync({
      imports: [ConfigModule],
      inject: [AppConfig],
      useFactory: (config: AppConfig) => ({
        secret: config.get('JWT_SECRET'),
        signOptions: { algorithm: 'HS256' },
      }),
    }),
  ],
  controllers: [AuthController, AccountsController],
  providers: [
    // ── Kernel bindings ──────────────────────────────────────────────────
    { provide: Clock, useClass: SystemClock },
    { provide: IdGenerator, useClass: RandomIdGenerator },
    AccessPolicy,

    // ── Ports → adapters ─────────────────────────────────────────────────
    { provide: IdentityRepository, useClass: PrismaIdentityRepository },
    { provide: PasswordCredentialRepository, useClass: PrismaPasswordCredentialRepository },
    { provide: SessionRepository, useClass: PrismaSessionRepository },
    { provide: SubjectDirectory, useClass: PrismaSubjectDirectory },
    { provide: PasswordHasher, useClass: Argon2PasswordHasher },
    { provide: SecretGenerator, useClass: CryptoSecretGenerator },
    { provide: TokenIssuer, useClass: JwtTokenIssuer },
    { provide: AccessTokenVerifier, useClass: JwtAccessTokenVerifier },
    { provide: AuthenticationStrategy, useClass: PasswordStrategy },

    /**
     * The denylist's own Redis connection.
     *
     * Phase 4 was expected to consolidate this with BullMQ's. It did not, and
     * deliberately: the two need opposite failure behaviour. BullMQ blocks on
     * long reads and requires `maxRetriesPerRequest: null`; the settings below
     * are the opposite on purpose, because a revocation check that hangs holds
     * a request open, which is worse than one that errors. BullMQ also takes
     * exclusive use of a connection for blocking commands.
     */
    {
      provide: Redis,
      useFactory: (config: AppConfig) =>
        new Redis(config.get('REDIS_URL'), {
          // Fail fast instead of buffering commands during an outage: a
          // revocation check that hangs is worse than one that errors, because
          // the request sits open holding a connection.
          maxRetriesPerRequest: 3,
          enableOfflineQueue: false,
        }),
      inject: [AppConfig],
    },
    { provide: AccessTokenDenylist, useClass: RedisAccessTokenDenylist },

    /**
     * Token lifetimes, read from validated env once. The application layer
     * depends on this policy rather than on AppConfig, which it is not
     * permitted to import (see auth-token.policy.ts).
     */
    {
      provide: AuthTokenPolicy,
      useFactory: (config: AppConfig): AuthTokenPolicy => ({
        accessTokenTtlSeconds: config.get('ACCESS_TOKEN_TTL_SECONDS'),
        refreshTokenTtlDays: config.get('REFRESH_TOKEN_TTL_DAYS'),
        temporaryPasswordTtlHours: config.get('TEMPORARY_PASSWORD_TTL_HOURS'),
      }),
      inject: [AppConfig],
    },

    // ── Application services & use cases ─────────────────────────────────
    SessionIssuer,
    RevocationService,
    LogInUseCase,
    RefreshSessionUseCase,
    LogOutUseCase,
    ChangePasswordUseCase,
    CreateAccountUseCase,
    ListAccountsUseCase,
    SetAccountStatusUseCase,
    ResetCredentialUseCase,

    // ── Interface ────────────────────────────────────────────────────────
    RefreshCookie,

    // ── Global guards (order matters — see the note above) ───────────────
    { provide: APP_GUARD, useClass: AuthenticatedGuard },
    // After authentication, so signed-in traffic is counted per user.
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: PasswordRotationGuard },
    { provide: APP_GUARD, useClass: CapabilityGuard },
    { provide: APP_GUARD, useClass: WorkspaceScopeGuard },
  ],
  exports: [AccessPolicy, Clock, IdGenerator, SubjectDirectory, IdentityRepository],
})
export class IdentityModule {}
