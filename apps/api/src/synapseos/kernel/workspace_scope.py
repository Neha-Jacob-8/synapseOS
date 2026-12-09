"""WorkspaceScope — the most important primitive in the codebase (§3.1).

It answers one question: whose workspace data may this request touch? Every
repository method that reads or writes personal workspace content takes one
and derives its `WHERE owner_id = ?` from `subject_user_id`. That makes "an
employee's assistant only sees their own data" a property of the architecture
rather than a rule each endpoint — and each LLM tool call — must remember.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any, Literal

from synapseos.kernel.authority import AccessPolicy, AuthenticatedActor, Role
from synapseos.kernel.errors import ForbiddenError, NotFoundError
from synapseos.kernel.ids import UserId

GrantReason = Literal["SELF", "HR_ELEVATED"]

AuditableAction = Literal[
    "ACCOUNT_CREATED",
    "ACCOUNT_ACTIVATED",
    "ACCOUNT_DEACTIVATED",
    "CREDENTIAL_RESET",
    "PASSWORD_CHANGED",
    "SESSION_REUSE_DETECTED",
    "TASK_REASSIGNED",
]


@dataclass(frozen=True, slots=True)
class ElevatedAccessRecord:
    actor_user_id: UserId
    subject_user_id: UserId
    justification: str | None


@dataclass(frozen=True, slots=True)
class AuditRecord:
    action: AuditableAction
    actor_user_id: UserId
    subject_user_id: UserId | None = None
    # Never workspace content — the trail records that something happened.
    metadata: dict[str, Any] | None = field(default=None)


class AuditTrail(ABC):
    @abstractmethod
    async def record_elevated_access(self, record: ElevatedAccessRecord) -> None:
        """Must durably persist before returning. A failure here DENIES the access."""

    @abstractmethod
    async def record(self, entry: AuditRecord) -> None: ...


class SubjectDirectory(ABC):
    @abstractmethod
    async def active_role_of(self, user_id: UserId) -> Role | None:
        """None when no ACTIVE account exists with that id."""


_SENTINEL = object()


class WorkspaceScope:
    """Possessing one is proof the permission check ran and — for elevated
    access — that the audit entry was written. `authorize` is the only way to
    get one; there is no way to widen a scope after construction."""

    __slots__ = ("actor_user_id", "grant_reason", "subject_user_id")

    subject_user_id: UserId
    actor_user_id: UserId
    grant_reason: GrantReason

    def __init__(self, token: object, subject: UserId, actor: UserId, reason: GrantReason) -> None:
        if token is not _SENTINEL:
            raise TypeError("WorkspaceScope is created by WorkspaceScope.authorize() only")
        object.__setattr__(self, "subject_user_id", subject)
        object.__setattr__(self, "actor_user_id", actor)
        object.__setattr__(self, "grant_reason", reason)

    def __setattr__(self, name: str, value: object) -> None:
        raise AttributeError("WorkspaceScope is immutable")

    def __repr__(self) -> str:
        return (
            f"WorkspaceScope(subject={self.subject_user_id}, actor={self.actor_user_id}, {self.grant_reason})"
        )

    @property
    def is_self(self) -> bool:
        return self.grant_reason == "SELF"

    @classmethod
    async def authorize(
        cls,
        *,
        actor: AuthenticatedActor,
        subject_user_id: UserId,
        policy: AccessPolicy,
        directory: SubjectDirectory,
        audit: AuditTrail,
        justification: str | None = None,
    ) -> WorkspaceScope:
        if actor.user_id == subject_user_id:
            return cls(_SENTINEL, subject_user_id, actor.user_id, "SELF")

        # NOT_FOUND rather than FORBIDDEN: a 403 would confirm the account
        # exists, turning this into an employee-directory oracle.
        def deny() -> NotFoundError:
            return NotFoundError("Workspace", "workspace.not_found")

        if not policy.can(actor, "employee_workspace:read"):
            raise deny()
        # The capability covers EMPLOYEE workspaces only — never another HR
        # user's or an Admin's.
        if await directory.active_role_of(subject_user_id) != "EMPLOYEE":
            raise deny()

        # Audit BEFORE the scope exists. If the write fails, no data is read:
        # unrecorded elevated access would defeat the point of the trail.
        try:
            await audit.record_elevated_access(
                ElevatedAccessRecord(actor.user_id, subject_user_id, justification)
            )
        except Exception as cause:
            raise ForbiddenError(
                "Elevated access could not be recorded, so it was not granted.",
                "access.audit_unavailable",
                {"cause": str(cause)},
            ) from cause

        return cls(_SENTINEL, subject_user_id, actor.user_id, "HR_ELEVATED")
