import { CanActivate, Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AccessTokenVerifier, UnauthorizedError, type AccessTokenClaims } from '../kernel';
import { IS_PUBLIC } from './auth.decorators';

export interface AuthenticatedRequest extends Request {
  actor?: { userId: AccessTokenClaims['userId']; role: AccessTokenClaims['role'] };
  claims?: AccessTokenClaims;
}

/**
 * Authentication, applied globally.
 *
 * Registered as an `APP_GUARD`, so every route is protected unless it carries
 * `@Public()`. The default direction matters: a new controller added in Phase 3
 * is authenticated before anyone remembers to think about it.
 */
@Injectable()
export class AuthenticatedGuard implements CanActivate {
  constructor(
    private readonly verifier: AccessTokenVerifier,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (this.isPublic(context)) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = extractBearerToken(request);

    if (token === null) {
      throw new UnauthorizedError('Authentication required', 'auth.missing_token');
    }

    // `verify` covers signature, expiry, claim shape AND revocation.
    const claims = await this.verifier.verify(token);
    if (claims === null) {
      throw new UnauthorizedError('Authentication required', 'auth.invalid_token');
    }

    request.claims = claims;
    /**
     * Only the two fields the authority model uses. The rest of the claims stay
     * on `request.claims` for the guards that need them — handlers get an
     * `AuthenticatedActor` and nothing more, so no use case can start making
     * decisions from a token id.
     */
    request.actor = { userId: claims.userId, role: claims.role };

    return true;
  }

  private isPublic(context: ExecutionContext): boolean {
    return (
      this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
        context.getHandler(),
        context.getClass(),
      ]) === true
    );
  }
}

/**
 * The access token travels in the Authorization header, never in a cookie.
 *
 * Only the refresh token is a cookie, and it is httpOnly and scoped to the
 * refresh path. Keeping the access token out of cookies is what makes CSRF
 * structurally impossible for authenticated calls: a cross-site form post
 * carries cookies automatically but cannot set this header.
 */
const extractBearerToken = (request: Request): string | null => {
  const header = request.headers.authorization;
  if (typeof header !== 'string') return null;

  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || value === undefined || value.length === 0) {
    return null;
  }
  return value;
};
