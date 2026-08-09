import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { AuthenticatedActor, Capability, WorkspaceScope } from '../kernel';

export const IS_PUBLIC = 'auth:public';
export const REQUIRED_CAPABILITY = 'auth:capability';
export const ALLOWED_DURING_ROTATION = 'auth:allowed-during-rotation';
export const REQUIRES_WORKSPACE_SCOPE = 'auth:workspace-scope';

/**
 * Opt OUT of authentication.
 *
 * Authentication is on by default (a global guard) and endpoints opt out, never
 * the reverse. With opt-in, a forgotten decorator produces a silently public
 * endpoint that no test notices; with opt-out, the same mistake produces a 401
 * on the first call.
 */
export const Public = (): MethodDecorator & ClassDecorator => SetMetadata(IS_PUBLIC, true);

/** Gate an endpoint on a capability from the grant table (§1.2). */
export const RequireCapability = (capability: Capability): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_CAPABILITY, capability);

/**
 * Reachable while a forced password rotation is outstanding.
 *
 * Only the handful of endpoints needed to complete the rotation, plus logout,
 * carry this. Everything else is blocked, which is what makes "forced" mean
 * something.
 */
export const AllowDuringPasswordRotation = (): MethodDecorator & ClassDecorator =>
  SetMetadata(ALLOWED_DURING_ROTATION, true);

/**
 * Declares that the handler reads workspace content, so `WorkspaceScope`
 * must be resolved and authorized before it runs (§3.1).
 *
 * The guard reads the optional `subjectUserId` query parameter; absent, the
 * subject is the caller. There is deliberately no way for a handler to build a
 * scope itself.
 *
 * Applied at CLASS level when every route on a controller reads workspace
 * content — opting each handler in individually means one forgotten decorator
 * is one unguarded endpoint.
 */
export const RequiresWorkspaceScope = (): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRES_WORKSPACE_SCOPE, true);

/** The authenticated caller. Present on every non-`@Public()` handler. */
export const CurrentActor = createParamDecorator(
  (_data: unknown, context: ExecutionContext): AuthenticatedActor => {
    const request = context.switchToHttp().getRequest<{ actor?: AuthenticatedActor }>();
    if (request.actor === undefined) {
      // A handler asking for the actor on a public route is a wiring mistake,
      // and failing loudly here beats handing back `undefined` that turns into
      // a query for `owner_id = undefined` three layers down.
      throw new Error(
        'CurrentActor used on a handler that is not authenticated. Remove @Public() or the decorator.',
      );
    }
    return request.actor;
  },
);

/**
 * The authorized `WorkspaceScope`. Requires `@RequiresWorkspaceScope()` on the
 * same handler.
 */
export const Scope = createParamDecorator(
  (_data: unknown, context: ExecutionContext): WorkspaceScope => {
    const request = context.switchToHttp().getRequest<{ workspaceScope?: WorkspaceScope }>();
    if (request.workspaceScope === undefined) {
      throw new Error(
        'Scope used without @RequiresWorkspaceScope() on the handler. The scope guard never ran, ' +
          'so no authorization check happened for this request.',
      );
    }
    return request.workspaceScope;
  },
);
