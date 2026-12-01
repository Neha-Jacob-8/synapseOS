/**
 * Domain error taxonomy.
 *
 * These are transport-agnostic: the domain says "this was not found", and the
 * HTTP layer decides that means 404. Keeping the mapping in one place
 * (`ProblemDetailsFilter`) means a use case never imports an HTTP status code.
 */

export type ErrorKind =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'UNAUTHORIZED'
  | 'PRECONDITION_FAILED'
  | 'RATE_LIMITED'
  | 'UNAVAILABLE'
  | 'INTERNAL';

export abstract class DomainError extends Error {
  abstract readonly kind: ErrorKind;

  /** Stable machine-readable code, e.g. `task.not_found`. Part of the API contract. */
  abstract readonly code: string;

  /** Safe to return to the client. Never include internal detail here. */
  readonly details: Readonly<Record<string, unknown>>;

  protected constructor(message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = new.target.name;
    this.details = Object.freeze({ ...details });
    Error.captureStackTrace?.(this, new.target);
  }
}

export class ValidationError extends DomainError {
  readonly kind = 'VALIDATION' as const;
  readonly code: string;

  constructor(message: string, code = 'validation.failed', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}

export class NotFoundError extends DomainError {
  readonly kind = 'NOT_FOUND' as const;
  readonly code: string;

  constructor(resource: string, code?: string, details?: Record<string, unknown>) {
    super(`${resource} not found`, details);
    this.code = code ?? `${resource.toLowerCase()}.not_found`;
  }
}

export class ConflictError extends DomainError {
  readonly kind = 'CONFLICT' as const;
  readonly code: string;

  constructor(message: string, code = 'resource.conflict', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}

/**
 * Authorization failure.
 *
 * NOTE (§3.1): a forbidden workspace access must not disclose whether the
 * requested resource exists. Callers should prefer returning NotFoundError for
 * cross-subject reads so the response is indistinguishable from a missing row.
 * ForbiddenError is for capability failures the actor already knows about
 * (e.g. an Employee hitting an HR-only account-management endpoint).
 */
export class ForbiddenError extends DomainError {
  readonly kind = 'FORBIDDEN' as const;
  readonly code: string;

  constructor(message = 'Insufficient permissions', code = 'access.forbidden', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}

export class UnauthorizedError extends DomainError {
  readonly kind = 'UNAUTHORIZED' as const;
  readonly code: string;

  constructor(message = 'Authentication required', code = 'auth.unauthorized') {
    super(message);
    this.code = code;
  }
}

export class PreconditionFailedError extends DomainError {
  readonly kind = 'PRECONDITION_FAILED' as const;
  readonly code: string;

  constructor(message: string, code = 'precondition.failed', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}

/** A rate limit the caller hit — theirs or an upstream provider's. */
export class RateLimitedError extends DomainError {
  readonly kind = 'RATE_LIMITED' as const;
  readonly code: string;

  constructor(message: string, code = 'rate_limited', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}

/**
 * An optional capability that is not configured, or an upstream it depends on
 * that is down. Distinct from INTERNAL: nothing is broken in this service, and
 * the client should say "not available right now" rather than "error".
 */
export class ServiceUnavailableError extends DomainError {
  readonly kind = 'UNAVAILABLE' as const;
  readonly code: string;

  constructor(message: string, code = 'service.unavailable', details?: Record<string, unknown>) {
    super(message, details);
    this.code = code;
  }
}
