"""Session issuance and revocation, shared by every use case that needs them."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

from synapseos.kernel import Clock, UserId, new_id
from synapseos.modules.identity.application.ports import (
    AccessTokenDenylist,
    AuthTokenPolicy,
    SecretGenerator,
    SessionRepository,
    TokenIssuer,
)
from synapseos.modules.identity.domain import Identity, Session


@dataclass(frozen=True, slots=True)
class IssuedSession:
    access_token: str
    access_token_expires_at: datetime
    refresh_token: str
    refresh_token_expires_at: datetime


class RevocationService:
    """Ending a session means touching two stores; getting only one is the
    classic bug (session rows stop refreshes while issued access tokens keep
    working). Every path that ends a session comes through here."""

    def __init__(
        self,
        sessions: SessionRepository,
        denylist: AccessTokenDenylist,
        policy: AuthTokenPolicy,
        clock: Clock,
    ) -> None:
        self._sessions = sessions
        self._denylist = denylist
        self._policy = policy
        self._clock = clock

    async def revoke_family(self, session_family_id: str) -> None:
        now = self._clock.now()
        await self._sessions.revoke_family(session_family_id, now)
        await self._denylist.revoke_family_before(session_family_id, now, self._horizon(now))

    async def revoke_user(self, user_id: UserId) -> None:
        """Cutoff is `now`, so a token issued after this call survives — how a
        password change keeps the caller signed in on this device only."""
        now = self._clock.now()
        await self._sessions.revoke_all_for_identity(user_id, now)
        await self._denylist.revoke_user_before(user_id, now, self._horizon(now))

    def _horizon(self, now: datetime) -> datetime:
        # Outlive any access token that could still be presented, plus skew.
        return now + timedelta(seconds=self._policy.access_token_ttl_seconds, minutes=5)


class SessionIssuer:
    """Turns a proven identity into a token pair. Shared by login and refresh so
    the claims they mint cannot drift."""

    def __init__(
        self,
        sessions: SessionRepository,
        tokens: TokenIssuer,
        secrets: SecretGenerator,
        policy: AuthTokenPolicy,
        clock: Clock,
    ) -> None:
        self._sessions = sessions
        self._tokens = tokens
        self._secrets = secrets
        self._policy = policy
        self._clock = clock

    async def begin(self, identity: Identity, must_change_password: bool) -> IssuedSession:
        now = self._clock.now()
        refresh_token = self._secrets.token()
        session = Session.begin(
            id=new_id(),
            identity_id=identity.id,
            refresh_token_hash=self._tokens.digest_refresh_token(refresh_token),
            family_id=new_id(),
            now=now,
            expires_at=self._refresh_expiry(now),
        )
        await self._sessions.create(session)
        return await self._with_access_token(identity, session, refresh_token, must_change_password)

    async def rotate(self, identity: Identity, current: Session, must_change_password: bool) -> IssuedSession:
        now = self._clock.now()
        refresh_token = self._secrets.token()
        successor = current.rotate(
            id=new_id(),
            refresh_token_hash=self._tokens.digest_refresh_token(refresh_token),
            now=now,
            expires_at=self._refresh_expiry(now),
        )
        await self._sessions.rotate(current, successor)
        return await self._with_access_token(identity, successor, refresh_token, must_change_password)

    async def retry(
        self, identity: Identity, retired: Session, must_change_password: bool
    ) -> IssuedSession | None:
        """Re-issue a successor the client never received (the retry window).
        None when the replay does not qualify."""
        now = self._clock.now()
        refresh_token = self._secrets.token()
        replacement = retired.retry_successor(
            id=new_id(),
            refresh_token_hash=self._tokens.digest_refresh_token(refresh_token),
            now=now,
            expires_at=self._refresh_expiry(now),
        )
        if not await self._sessions.replace_unused_successors(retired, replacement, now):
            return None
        return await self._with_access_token(identity, replacement, refresh_token, must_change_password)

    async def _with_access_token(
        self, identity: Identity, session: Session, refresh_token: str, must_change_password: bool
    ) -> IssuedSession:
        # `must_change_password` rides in the token so the rotation guard costs
        # no database read. Safe: the only way to clear it is a password change,
        # which issues a new pair — a stale True can never become a stale False.
        access = await self._tokens.issue_access_token(
            user_id=identity.id,
            role=identity.role,
            session_family_id=session.family_id,
            must_change_password=must_change_password,
        )
        return IssuedSession(
            access_token=access.token,
            access_token_expires_at=access.expires_at,
            refresh_token=refresh_token,
            refresh_token_expires_at=session.expires_at,
        )

    def _refresh_expiry(self, now: datetime) -> datetime:
        return now + timedelta(days=self._policy.refresh_token_ttl_days)
