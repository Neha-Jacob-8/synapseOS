import { CanActivate, Injectable, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  AccessPolicy,
  AuditTrail,
  ForbiddenError,
  SubjectDirectory,
  UserId,
  ValidationError,
  WorkspaceScope,
  isUuid,
} from '../kernel';
import { REQUIRES_WORKSPACE_SCOPE } from './auth.decorators';
import type { AuthenticatedRequest } from './authenticated.guard';

interface ScopedRequest extends AuthenticatedRequest {
  workspaceScope?: WorkspaceScope;
}

/**
 * The one place `WorkspaceScope.authorize()` is called (§3.1).
 *
 * Three rules make the security model auditable by reading a single file, and
 * this guard is the first of them:
 *
 *   1. `authorize()` is called exactly once per request, HERE.
 *   2. `WorkspaceScope` is immutable, with no widening methods.
 *   3. Every repository and agent-tool factory takes a scope it cannot forge.
 *
 * Handlers receive the finished scope through the `@Scope()` parameter
 * decorator. No use case, repository, or LLM tool ever constructs one, so
 * "where did this request's authority come from?" has exactly one answer.
 */
@Injectable()
export class WorkspaceScopeGuard implements CanActivate {
  constructor(
    private readonly policy: AccessPolicy,
    private readonly directory: SubjectDirectory,
    private readonly audit: AuditTrail,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<boolean>(REQUIRES_WORKSPACE_SCOPE, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (required !== true) return true;

    const request = context.switchToHttp().getRequest<ScopedRequest>();
    const { actor } = request;

    if (actor === undefined) {
      throw new ForbiddenError('Insufficient permissions', 'access.forbidden');
    }

    /**
     * The subject comes from an explicit query parameter, and defaults to the
     * caller. Defaulting the other way — requiring every client to send its own
     * id — would mean a client that forgets to becomes a client reading
     * somebody else's data by omission.
     */
    const requested = request.query['subjectUserId'];
    const subjectUserId =
      requested === undefined ? actor.userId : parseSubjectId(requested);

    const justification = readJustification(request.query['justification']);

    const scope = await WorkspaceScope.authorize({
      actor,
      subjectUserId,
      policy: this.policy,
      directory: this.directory,
      audit: this.audit,
      ...(justification === undefined ? {} : { justification }),
    });

    if (scope.isErr()) {
      throw scope.unwrapErr();
    }

    request.workspaceScope = scope.unwrap();
    return true;
  }
}

const parseSubjectId = (value: unknown): UserId => {
  if (typeof value !== 'string' || !isUuid(value)) {
    throw new ValidationError('subjectUserId must be a UUID', 'request.invalid_subject');
  }
  return UserId(value);
};

const readJustification = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  // Truncated to the audit column's width here rather than letting the INSERT
  // fail — a rejected audit write denies the whole request (§3.1).
  return trimmed.length === 0 ? undefined : trimmed.slice(0, 1000);
};
