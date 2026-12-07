"""The person (§3.5).

Holds no password and knows nothing about how the user proved who they are —
which is what makes adding SSO a new strategy rather than a schema change.
Status is a state machine: "created but never logged in" and "was active and
has been revoked" need different handling.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from synapseos.kernel import ConflictError, PreconditionFailedError, Role, UserId, ValidationError
from synapseos.modules.identity.domain.email import Email

AccountStatus = Literal["PENDING", "ACTIVE", "DEACTIVATED"]


class Identity:
    def __init__(
        self,
        *,
        id: UserId,
        email: Email,
        display_name: str,
        role: Role,
        status: AccountStatus,
        created_by_id: UserId | None,
        deactivated_at: datetime | None,
        created_at: datetime,
    ) -> None:
        self.id = id
        self.email = email
        self._display_name = display_name
        self.role: Role = role
        self._status: AccountStatus = status
        self.created_by_id = created_by_id
        self._deactivated_at = deactivated_at
        self.created_at = created_at

    @property
    def display_name(self) -> str:
        return self._display_name

    @property
    def status(self) -> AccountStatus:
        return self._status

    @property
    def deactivated_at(self) -> datetime | None:
        return self._deactivated_at

    @property
    def is_active(self) -> bool:
        return self._status == "ACTIVE"

    @property
    def can_authenticate(self) -> bool:
        """PENDING accounts can still log in — that first login is what activates them."""
        return self._status in ("PENDING", "ACTIVE")

    @classmethod
    def provision(
        cls,
        *,
        id: UserId,
        email: Email,
        display_name: str,
        role: Role,
        created_by_id: UserId | None,
        now: datetime,
    ) -> Identity:
        name = display_name.strip()
        if not name:
            raise ValidationError("Display name is required", "identity.display_name_required")
        if len(name) > 120:
            raise ValidationError("Display name is too long", "identity.display_name_invalid")
        return cls(
            id=id,
            email=email,
            display_name=name,
            role=role,
            status="PENDING",
            created_by_id=created_by_id,
            deactivated_at=None,
            created_at=now,
        )

    def activate(self) -> None:
        """Completing a first login, or a reactivation. Old sessions stay revoked."""
        if self._status == "ACTIVE":
            raise ConflictError("Account is already active", "identity.already_active")
        self._status = "ACTIVE"
        self._deactivated_at = None

    def deactivate(self, now: datetime) -> None:
        if self._status == "DEACTIVATED":
            raise ConflictError("Account is already deactivated", "identity.already_deactivated")
        self._status = "DEACTIVATED"
        self._deactivated_at = now

    def rename(self, display_name: str) -> None:
        name = display_name.strip()
        if not name or len(name) > 120:
            raise ValidationError("Display name is invalid", "identity.display_name_invalid")
        self._display_name = name

    @staticmethod
    def assert_not_self(actor_user_id: UserId, target_user_id: UserId) -> None:
        """An Admin deactivating themselves locks the organisation out of Admin
        capability; recoverable only from the database."""
        if actor_user_id == target_user_id:
            raise PreconditionFailedError(
                "An account cannot change its own activation state", "identity.self_lifecycle_change"
            )
