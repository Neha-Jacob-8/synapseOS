"""A refresh-token lineage.

Refresh tokens ROTATE: every use retires the presented token and issues a
successor in the same family. A retired token presented again means two
parties hold it — the original was copied — so the whole family is revoked.

With one exception, the RETRY WINDOW: a browser that reloads mid-refresh, or
two tabs refreshing at once, present the retired token again having never
received its successor. Within a few seconds of the rotation, and only while
no successor has ever been used, that is a lost response rather than a copy:
the unused successors are revoked and a fresh one is issued, so the family
still has exactly one live token. Outside the window, or once any successor
has been used, it is reuse.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from typing import Final, Literal

from synapseos.kernel import UserId

SessionUnusable = Literal["REUSED", "REVOKED", "EXPIRED"]

# Long enough for a reload or a second tab, short enough that a copied token
# is almost never presented inside it. The same order as identity providers'
# "reuse interval" defaults.
RETRY_WINDOW: Final = timedelta(seconds=10)


class Session:
    def __init__(
        self,
        *,
        id: str,
        identity_id: UserId,
        refresh_token_hash: str,
        family_id: str,
        issued_at: datetime,
        expires_at: datetime,
        rotated_at: datetime | None = None,
        revoked_at: datetime | None = None,
    ) -> None:
        self.id = id
        self.identity_id = identity_id
        self.refresh_token_hash = refresh_token_hash
        self.family_id = family_id
        self.issued_at = issued_at
        self.expires_at = expires_at
        self._rotated_at = rotated_at
        self._revoked_at = revoked_at

    @property
    def rotated_at(self) -> datetime | None:
        return self._rotated_at

    @property
    def revoked_at(self) -> datetime | None:
        return self._revoked_at

    @classmethod
    def begin(
        cls,
        *,
        id: str,
        identity_id: UserId,
        refresh_token_hash: str,
        family_id: str,
        now: datetime,
        expires_at: datetime,
    ) -> Session:
        return cls(
            id=id,
            identity_id=identity_id,
            refresh_token_hash=refresh_token_hash,
            family_id=family_id,
            issued_at=now,
            expires_at=expires_at,
        )

    def unusable_reason(self, now: datetime) -> SessionUnusable | None:
        """None when usable. Rotation is checked before revocation so a family
        revoked BY reuse detection still reports REUSED on the next replay."""
        if self._rotated_at is not None:
            return "REUSED"
        if self._revoked_at is not None:
            return "REVOKED"
        if self.expires_at <= now:
            return "EXPIRED"
        return None

    def rotate(self, *, id: str, refresh_token_hash: str, now: datetime, expires_at: datetime) -> Session:
        """Retire this token and return its successor. Both must be persisted in
        ONE transaction, or a family can end up with two live tokens."""
        self._rotated_at = now
        return Session(
            id=id,
            identity_id=self.identity_id,
            refresh_token_hash=refresh_token_hash,
            family_id=self.family_id,
            issued_at=now,
            expires_at=expires_at,
        )

    def may_retry(self, now: datetime) -> bool:
        """Presented again within the retry window of its own rotation, and not
        revoked since (a logout or reuse detection revokes rotated rows too).
        Whether its successors are still unused is the repository's check,
        made under a lock."""
        return (
            self._rotated_at is not None
            and self._revoked_at is None
            and self.expires_at > now
            and now - self._rotated_at <= RETRY_WINDOW
        )

    def retry_successor(
        self, *, id: str, refresh_token_hash: str, now: datetime, expires_at: datetime
    ) -> Session:
        """A replacement for the successor the client never received."""
        if self._rotated_at is None:
            raise ValueError("Only a rotated session has a successor to replace")
        return Session(
            id=id,
            identity_id=self.identity_id,
            refresh_token_hash=refresh_token_hash,
            family_id=self.family_id,
            issued_at=now,
            expires_at=expires_at,
        )

    def revoke(self, now: datetime) -> None:
        if self._revoked_at is None:
            self._revoked_at = now
