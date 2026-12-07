"""The shared kernel: pure building blocks every layer may use.

Nothing in here imports a framework, a database driver or the network. The
domain layer of every module may import this package and nothing else from
outside its own module — import-linter enforces it.
"""

from synapseos.kernel.clock import Clock, FixedClock, SystemClock
from synapseos.kernel.errors import (
    ConflictError,
    DomainError,
    ErrorKind,
    ForbiddenError,
    InternalError,
    NotFoundError,
    PreconditionFailedError,
    RateLimitedError,
    ServiceUnavailableError,
    UnauthorizedError,
    ValidationError,
)
from synapseos.kernel.ids import (
    ActionItemId,
    DocumentId,
    MeetingId,
    TaskId,
    UserId,
    is_uuid,
    new_id,
)

__all__ = [
    "ActionItemId",
    "Clock",
    "ConflictError",
    "DocumentId",
    "DomainError",
    "ErrorKind",
    "FixedClock",
    "ForbiddenError",
    "InternalError",
    "MeetingId",
    "NotFoundError",
    "PreconditionFailedError",
    "RateLimitedError",
    "ServiceUnavailableError",
    "SystemClock",
    "TaskId",
    "UnauthorizedError",
    "UserId",
    "ValidationError",
    "is_uuid",
    "new_id",
]
