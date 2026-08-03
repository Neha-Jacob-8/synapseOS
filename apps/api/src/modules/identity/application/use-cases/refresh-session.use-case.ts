import { Injectable, Logger } from '@nestjs/common';
import { AuditTrail, Clock, UnauthorizedError, err, ok, type Result } from '../../../../shared/kernel';
import type { Identity } from '../../domain/identity.entity';
import { IdentityRepository, PasswordCredentialRepository } from '../ports/identity.repository';
import { SessionRepository } from '../ports/session.repository';
import { TokenIssuer } from '../ports/token-issuer.port';
import { RevocationService } from '../services/revocation.service';
import { SessionIssuer, type IssuedSession } from '../services/session-issuer.service';

export interface RefreshResult {
  readonly identity: Identity;
  readonly session: IssuedSession;
  readonly mustChangePassword: boolean;
}

/**
 * Exchange a refresh token for a new pair.
 *
 * The reuse-detection branch is the reason this use case is more than three
 * lines. Rotation means an honest client never presents the same refresh token
 * twice; if one arrives, either the token leaked or a copy of it is in play.
 * Either way the safe response is to tear down the whole lineage — the
 * alternative is letting an attacker who stole one token keep refreshing
 * indefinitely while the real user notices nothing.
 */
@Injectable()
export class RefreshSessionUseCase {
  private readonly logger = new Logger(RefreshSessionUseCase.name);

  constructor(
    private readonly sessions: SessionRepository,
    private readonly identities: IdentityRepository,
    private readonly credentials: PasswordCredentialRepository,
    private readonly issuer: SessionIssuer,
    private readonly tokens: TokenIssuer,
    private readonly revocation: RevocationService,
    private readonly audit: AuditTrail,
    private readonly clock: Clock,
  ) {}

  async execute(refreshToken: string): Promise<Result<RefreshResult, UnauthorizedError>> {
    const rejected = (): Result<RefreshResult, UnauthorizedError> =>
      err(new UnauthorizedError('Session is no longer valid', 'auth.session_invalid'));

    const now = this.clock.now();
    const session = await this.sessions.findByRefreshTokenHash(
      this.tokens.digestRefreshToken(refreshToken),
    );

    if (session === null) {
      return rejected();
    }

    const usability = session.checkUsable(now);

    if (!usability.usable) {
      if (usability.reason === 'REUSED') {
        await this.handleReuse(session.familyId, session.identityId);
      }
      return rejected();
    }

    const identity = await this.identities.findById(session.identityId);

    // Deactivated mid-session: stop here and clear the rest of the lineage so
    // the client cannot simply retry with a sibling token.
    if (identity === null || !identity.canAuthenticate) {
      await this.sessions.revokeFamily(session.familyId, now);
      return rejected();
    }

    const credential = await this.credentials.findByIdentityId(identity.id);
    const mustChangePassword = credential?.mustChangePassword ?? false;

    return ok({
      identity,
      mustChangePassword,
      session: await this.issuer.rotate(identity, session, mustChangePassword),
    });
  }

  private async handleReuse(
    familyId: string,
    identityId: RefreshResult['identity']['id'],
  ): Promise<void> {
    this.logger.warn(
      { familyId, identityId },
      'Refresh token reuse detected — revoking the entire session family',
    );

    // Session rows only govern future refreshes; access tokens already issued
    // under this family stay valid until they expire unless denylisted too.
    await this.revocation.revokeFamily(familyId);

    /**
     * Recorded even though it is not an authorization grant. A leaked token is
     * exactly the kind of event someone reviewing the trail later needs to
     * find, and it is invisible in application logs once they rotate.
     */
    await this.audit
      .record({
        action: 'SESSION_REUSE_DETECTED',
        actorUserId: identityId,
        subjectUserId: identityId,
        metadata: { familyId },
      })
      .catch((cause: unknown) => {
        // Unlike elevated access, a failed audit write here must not undo the
        // revocation — the revocation is the protective action and has already
        // happened.
        this.logger.error({ err: cause }, 'Failed to record session reuse audit entry');
      });
  }

}
