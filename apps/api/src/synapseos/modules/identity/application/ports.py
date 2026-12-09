"""What the identity use cases need from the outside world."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from synapseos.kernel import Role, UserId
from synapseos.modules.identity.domain import Email, Identity, PasswordCredential, Session


@dataclass(frozen=True, slots=True)
class AuthTokenPolicy:
    access_token_ttl_seconds: int
    refresh_token_ttl_days: int
    temporary_password_ttl_hours: int


class IdentityRepository(ABC):
    @abstractmethod
    async def find_by_id(self, id: UserId) -> Identity | None: ...

    @abstractmethod
    async def find_by_email(self, email: Email) -> Identity | None: ...

    @abstractmethod
    async def list_by_roles(self, roles: Sequence[Role]) -> list[Identity]: ...

    @abstractmethod
    async def create_with_credential(self, identity: Identity, credential: PasswordCredential) -> None:
        """One transaction: an identity with no credential cannot log in and
        cannot be repaired through the API."""

    @abstractmethod
    async def save(self, identity: Identity) -> None: ...


class PasswordCredentialRepository(ABC):
    @abstractmethod
    async def find_by_identity_id(self, identity_id: UserId) -> PasswordCredential | None: ...

    @abstractmethod
    async def save(self, credential: PasswordCredential) -> None: ...


class SessionRepository(ABC):
    @abstractmethod
    async def find_by_refresh_token_hash(self, hash: str) -> Session | None: ...

    @abstractmethod
    async def create(self, session: Session) -> None: ...

    @abstractmethod
    async def rotate(self, retired: Session, successor: Session) -> None:
        """Retire one token and store its successor atomically."""

    @abstractmethod
    async def replace_unused_successors(self, retired: Session, replacement: Session, now: datetime) -> bool:
        """The retry window's atomic step. Revokes every live session issued
        since `retired` rotated and stores `replacement` — but only if none of
        them was ever used and one is still live. False, writing nothing,
        otherwise: then the replay is reuse."""

    @abstractmethod
    async def revoke_family(self, family_id: str, now: datetime) -> None: ...

    @abstractmethod
    async def revoke_all_for_identity(self, identity_id: UserId, now: datetime) -> None: ...


class PasswordHasher(ABC):
    @abstractmethod
    async def hash(self, plaintext: str) -> str: ...

    @abstractmethod
    async def verify(self, hash: str, plaintext: str) -> bool:
        """Constant-time in the secret; False — never an exception — for a malformed hash."""

    @abstractmethod
    def needs_rehash(self, hash: str) -> bool: ...


class SecretGenerator(ABC):
    @abstractmethod
    def token(self) -> str:
        """URL-safe, high-entropy: the refresh token."""

    @abstractmethod
    def temporary_password(self) -> str:
        """Readable, because a human retypes it."""


@dataclass(frozen=True, slots=True)
class IssuedAccessToken:
    token: str
    token_id: str
    issued_at: datetime
    expires_at: datetime


class TokenIssuer(ABC):
    @abstractmethod
    async def issue_access_token(
        self, *, user_id: UserId, role: Role, session_family_id: str, must_change_password: bool
    ) -> IssuedAccessToken: ...

    @abstractmethod
    def digest_refresh_token(self, token: str) -> str:
        """Stable one-way digest, for storage."""


class AccessTokenDenylist(ABC):
    """Revocation for self-validating JWTs. Bulk revocation is by WATERMARK —
    "every token issued before T" — so the replacement token minted by the
    operation that triggered it survives."""

    @abstractmethod
    async def revoke_token(self, token_id: str, not_after: datetime) -> None: ...

    @abstractmethod
    async def revoke_family_before(
        self, session_family_id: str, cutoff: datetime, not_after: datetime
    ) -> None: ...

    @abstractmethod
    async def revoke_user_before(self, user_id: UserId, cutoff: datetime, not_after: datetime) -> None: ...

    @abstractmethod
    async def is_revoked(
        self, *, token_id: str, session_family_id: str, user_id: UserId, issued_at: datetime
    ) -> bool: ...


class AuthenticationStrategy(ABC):
    """The seam that makes SSO additive (§3.5). Every failure raises the same
    UnauthorizedError — distinguishing them is an account-enumeration oracle."""

    @abstractmethod
    async def authenticate(self, email: str, password: str) -> Identity: ...
