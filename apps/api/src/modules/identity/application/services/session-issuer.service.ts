import { Injectable } from '@nestjs/common';
import { Clock, IdGenerator } from '../../../../shared/kernel';
import type { Identity } from '../../domain/identity.entity';
import { Session } from '../../domain/session.entity';
import { AuthTokenPolicy } from '../auth-token.policy';
import { SecretGenerator } from '../ports/password-hasher.port';
import { SessionRepository } from '../ports/session.repository';
import { TokenIssuer } from '../ports/token-issuer.port';

export interface IssuedSession {
  readonly accessToken: string;
  readonly accessTokenExpiresAt: Date;
  readonly refreshToken: string;
  readonly refreshTokenExpiresAt: Date;
}

/**
 * Turns a proven identity into a token pair. Shared by login and refresh so
 * the two cannot drift — a subtle difference in what claims a refreshed token
 * carries is the kind of bug that only shows up as an authorization gap.
 */
@Injectable()
export class SessionIssuer {
  constructor(
    private readonly sessions: SessionRepository,
    private readonly tokens: TokenIssuer,
    private readonly secrets: SecretGenerator,
    private readonly policy: AuthTokenPolicy,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
  ) {}

  /** A fresh login: starts a new session family. */
  async begin(identity: Identity, mustChangePassword: boolean): Promise<IssuedSession> {
    const now = this.clock.now();
    const familyId = this.ids.uuid();
    const refreshToken = this.secrets.token();

    const session = Session.begin({
      id: this.ids.uuid(),
      identityId: identity.id,
      refreshTokenHash: this.tokens.digestRefreshToken(refreshToken),
      familyId,
      now,
      expiresAt: this.refreshExpiry(now),
    });

    await this.sessions.create(session);

    return this.withAccessToken(identity, session, refreshToken, mustChangePassword);
  }

  /**
   * Exchange a refresh token for its successor. The retired token and the new
   * one are persisted in a single transaction (see `SessionRepository.rotate`).
   */
  async rotate(
    identity: Identity,
    current: Session,
    mustChangePassword: boolean,
  ): Promise<IssuedSession> {
    const now = this.clock.now();
    const refreshToken = this.secrets.token();

    const successor = current.rotate({
      id: this.ids.uuid(),
      refreshTokenHash: this.tokens.digestRefreshToken(refreshToken),
      now,
      expiresAt: this.refreshExpiry(now),
    });

    await this.sessions.rotate(current, successor);

    return this.withAccessToken(identity, successor, refreshToken, mustChangePassword);
  }

  private async withAccessToken(
    identity: Identity,
    session: Session,
    refreshToken: string,
    mustChangePassword: boolean,
  ): Promise<IssuedSession> {
    const access = await this.tokens.issueAccessToken({
      userId: identity.id,
      role: identity.role,
      sessionFamilyId: session.familyId,
      /**
       * Carried in the token so the rotation guard costs no database round
       * trip on every request. It is safe to trust here because the ONLY way
       * to clear the flag is to change the password, and that endpoint issues
       * a new token pair — a stale `true` can never become a stale `false`.
       */
      mustChangePassword,
    });

    return {
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken,
      refreshTokenExpiresAt: session.expiresAt,
    };
  }

  private refreshExpiry(now: Date): Date {
    return new Date(now.getTime() + this.policy.refreshTokenTtlDays * 24 * 60 * 60 * 1000);
  }
}
