import { CanActivate, Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AccessPolicy, ForbiddenError, type Capability } from '../kernel';
import { REQUIRED_CAPABILITY } from './auth.decorators';
import type { AuthenticatedRequest } from './authenticated.guard';

/**
 * Capability enforcement for administrative endpoints.
 *
 * This is the ADMINISTRATIVE axis only (§1.2) — "may this actor manage
 * accounts?". The workspace-access axis is a different question with a
 * different answer, and it is enforced by `WorkspaceScopeGuard`, not here.
 * Conflating them is how Admin ends up able to read employee data.
 */
@Injectable()
export class CapabilityGuard implements CanActivate {
  constructor(
    private readonly policy: AccessPolicy,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const required = this.reflector.getAllAndOverride<Capability | undefined>(
      REQUIRED_CAPABILITY,
      [context.getHandler(), context.getClass()],
    );

    if (required === undefined) return true;

    const { actor } = context.switchToHttp().getRequest<AuthenticatedRequest>();

    // Unreachable through the guard chain — `AuthenticatedGuard` runs first and
    // rejects anonymous calls. Belt and braces: if the ordering is ever changed,
    // this must fail closed rather than read `undefined.role`.
    if (actor === undefined) {
      throw new ForbiddenError('Insufficient permissions', 'access.forbidden');
    }

    if (!this.policy.can(actor, required)) {
      /**
       * FORBIDDEN, not NOT_FOUND, and that is deliberate — the opposite of the
       * rule for workspace reads. An employee hitting an account-management
       * endpoint learns nothing they did not already know: the endpoint's
       * existence is in the OpenAPI spec they were given.
       */
      throw new ForbiddenError('Insufficient permissions', 'access.forbidden', {
        requiredCapability: required,
      });
    }

    return true;
  }
}
