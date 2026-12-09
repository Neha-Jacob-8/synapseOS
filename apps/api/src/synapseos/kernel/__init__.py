"""The shared kernel: pure building blocks every layer may use.

Nothing in here imports a framework, a database driver or the network. The
domain layer of every module may import this package and nothing else from
outside its own module — import-linter enforces it.
"""

from synapseos.kernel.access_token import AccessTokenClaims, AccessTokenVerifier
from synapseos.kernel.authority import ROLES, AccessPolicy, AuthenticatedActor, Capability, Role, is_role
from synapseos.kernel.clock import Clock, FixedClock, SystemClock, iso, utc_now
from synapseos.kernel.embedding import EmbeddingProvider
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
from synapseos.kernel.events import AggregateRoot, DomainEvent
from synapseos.kernel.file_storage import AudioStorage, FileStorage, PresignedUrl, StoredObject
from synapseos.kernel.ids import (
    ActionItemId,
    AuditEntryId,
    ConversationId,
    DocumentId,
    MeetingId,
    TaskId,
    UserId,
    is_uuid,
    new_id,
)
from synapseos.kernel.malware import MalwareScanner, NoMalwareScanner, ScannerUnavailable, ScanVerdict
from synapseos.kernel.workspace_scope import (
    AuditableAction,
    AuditRecord,
    AuditTrail,
    ElevatedAccessRecord,
    GrantReason,
    SubjectDirectory,
    WorkspaceScope,
)

__all__ = [
    "ROLES",
    "AccessPolicy",
    "AccessTokenClaims",
    "AccessTokenVerifier",
    "ActionItemId",
    "AggregateRoot",
    "AudioStorage",
    "AuditEntryId",
    "AuditRecord",
    "AuditTrail",
    "AuditableAction",
    "AuthenticatedActor",
    "Capability",
    "Clock",
    "ConflictError",
    "ConversationId",
    "DocumentId",
    "DomainError",
    "DomainEvent",
    "ElevatedAccessRecord",
    "EmbeddingProvider",
    "ErrorKind",
    "FileStorage",
    "FixedClock",
    "ForbiddenError",
    "GrantReason",
    "InternalError",
    "MalwareScanner",
    "MeetingId",
    "NoMalwareScanner",
    "NotFoundError",
    "PreconditionFailedError",
    "PresignedUrl",
    "RateLimitedError",
    "Role",
    "ScanVerdict",
    "ScannerUnavailable",
    "ServiceUnavailableError",
    "StoredObject",
    "SubjectDirectory",
    "SystemClock",
    "TaskId",
    "UnauthorizedError",
    "UserId",
    "ValidationError",
    "WorkspaceScope",
    "is_role",
    "is_uuid",
    "iso",
    "new_id",
    "utc_now",
]
