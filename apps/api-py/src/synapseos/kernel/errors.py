"""Domain errors.

The TypeScript implementation returned `Result` values; idiomatic Python
raises. What must NOT change is the contract with clients: every error has a
`kind` (which decides the HTTP status) and a stable machine-readable `code`
(e.g. `tasks.not_found`) that the frontend branches on. The HTTP layer maps
these to `application/problem+json` exactly as before.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Any


class ErrorKind(StrEnum):
    VALIDATION = "VALIDATION"
    NOT_FOUND = "NOT_FOUND"
    CONFLICT = "CONFLICT"
    FORBIDDEN = "FORBIDDEN"
    UNAUTHORIZED = "UNAUTHORIZED"
    PRECONDITION_FAILED = "PRECONDITION_FAILED"
    RATE_LIMITED = "RATE_LIMITED"
    UNAVAILABLE = "UNAVAILABLE"
    INTERNAL = "INTERNAL"


class DomainError(Exception):
    """Base for every error a client may see. Never raise it directly."""

    kind: ErrorKind = ErrorKind.INTERNAL
    default_code: str = "internal.unexpected"

    def __init__(self, message: str, code: str | None = None, details: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code or self.default_code
        self.details: dict[str, Any] = dict(details or {})


class ValidationError(DomainError):
    kind = ErrorKind.VALIDATION
    default_code = "validation.failed"


class NotFoundError(DomainError):
    """`NotFoundError("Task", "tasks.not_found")` → "Task not found"."""

    kind = ErrorKind.NOT_FOUND
    default_code = "resource.not_found"

    def __init__(self, resource: str, code: str | None = None, details: dict[str, Any] | None = None) -> None:
        # Same default as the TypeScript implementation: `<resource>.not_found`.
        super().__init__(f"{resource} not found", code or f"{resource.lower()}.not_found", details)


class ConflictError(DomainError):
    kind = ErrorKind.CONFLICT
    default_code = "resource.conflict"


class ForbiddenError(DomainError):
    kind = ErrorKind.FORBIDDEN
    default_code = "auth.forbidden"


class UnauthorizedError(DomainError):
    kind = ErrorKind.UNAUTHORIZED
    default_code = "auth.unauthorized"


class PreconditionFailedError(DomainError):
    kind = ErrorKind.PRECONDITION_FAILED
    default_code = "precondition.failed"


class RateLimitedError(DomainError):
    kind = ErrorKind.RATE_LIMITED
    default_code = "rate_limited"


class ServiceUnavailableError(DomainError):
    """An optional capability that is not configured, or an upstream that is down."""

    kind = ErrorKind.UNAVAILABLE
    default_code = "service.unavailable"


class InternalError(DomainError):
    kind = ErrorKind.INTERNAL
    default_code = "internal.unexpected"
