import { CanActivate, Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PreconditionFailedError } from '../kernel';
import { ALLOWED_DURING_ROTATION, IS_PUBLIC } from './auth.decorators';
import type { AuthenticatedRequest } from './authenticated.guard';

/**
 * Forced password rotation (§3.5).
 *
 * A user holding a temporary password can reach exactly two things: the
 * change-password endpoint and logout. Everything else returns 412 with
 * `auth.password_change_required` until the rotation is done.
 *
 * Global and opt-out, like authentication. If endpoints had to opt IN to being
 * blocked, the forced rotation would cover only the endpoints someone
 * remembered to annotate — which is no forced rotation at all.
 */
@Injectable()
export class PasswordRotationGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const allowed = this.reflector.getAllAndOverride<boolean>(
      ALLOWED_DURING_ROTATION,
      [context.getHandler(), context.getClass()],
    );
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (allowed === true || isPublic === true) return true;

    const { claims } = context.switchToHttp().getRequest<AuthenticatedRequest>();
    if (claims?.mustChangePassword !== true) return true;

    /**
     * 412 Precondition Failed, not 403, and the distinction is what lets the
     * frontend react correctly: 403 means "you may never do this", 412 means
     * "do this other thing first, then retry". A blanket 403 would leave a
     * client unable to tell a permissions problem from a setup step.
     *
     * Clients should branch on the stable `code` in the problem+json body
     * rather than the status — that is the part of the envelope we promise not
     * to change.
     */
    throw new PreconditionFailedError(
      'Password must be changed before continuing',
      'auth.password_change_required',
    );
  }
}
