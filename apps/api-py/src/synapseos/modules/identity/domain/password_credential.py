"""Proof of identity by password (§3.5). Never sees a plaintext password."""

from __future__ import annotations

from datetime import datetime

from synapseos.kernel import UserId


class PasswordCredential:
    def __init__(
        self,
        *,
        identity_id: UserId,
        hash: str,
        must_change_password: bool,
        temporary_expires_at: datetime | None,
        password_changed_at: datetime,
    ) -> None:
        self.identity_id = identity_id
        self._hash = hash
        self._must_change_password = must_change_password
        self._temporary_expires_at = temporary_expires_at
        self._password_changed_at = password_changed_at

    @property
    def hash(self) -> str:
        return self._hash

    @property
    def must_change_password(self) -> bool:
        return self._must_change_password

    @property
    def temporary_expires_at(self) -> datetime | None:
        return self._temporary_expires_at

    @property
    def password_changed_at(self) -> datetime:
        return self._password_changed_at

    @classmethod
    def issue_temporary(
        cls, *, identity_id: UserId, hash: str, expires_at: datetime, now: datetime
    ) -> PasswordCredential:
        """Both mechanisms are needed: the flag blocks every endpoint until the
        password is rotated, the expiry stops an unread temp password staying
        valid forever."""
        return cls(
            identity_id=identity_id,
            hash=hash,
            must_change_password=True,
            temporary_expires_at=expires_at,
            password_changed_at=now,
        )

    def is_expired(self, now: datetime) -> bool:
        return self._temporary_expires_at is not None and self._temporary_expires_at <= now

    def restamp(self, hash: str) -> None:
        """Same secret, stronger hash. The rotation flag survives: a rehashed
        temporary password is still a temporary password."""
        self._hash = hash

    def replace_with(self, hash: str, now: datetime) -> None:
        """The user chose this one themselves: rotation satisfied, expiry cleared."""
        self._hash = hash
        self._must_change_password = False
        self._temporary_expires_at = None
        self._password_changed_at = now
