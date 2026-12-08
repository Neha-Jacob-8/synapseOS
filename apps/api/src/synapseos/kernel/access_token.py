"""What a verified access token asserts.

In the kernel because it is the contract between two parts that must not
import each other: the identity module mints tokens, the HTTP guard consumes
them.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime

from synapseos.kernel.authority import Role
from synapseos.kernel.ids import UserId


@dataclass(frozen=True, slots=True)
class AccessTokenClaims:
    user_id: UserId
    role: Role
    token_id: str
    session_family_id: str
    must_change_password: bool
    # Millisecond precision, carried as a custom claim (`ims`), because
    # revocation works by watermark and `iat` is whole seconds: a replacement
    # token issued in the same second as the cutoff would be rejected.
    issued_at: datetime


class AccessTokenVerifier(ABC):
    @abstractmethod
    async def verify(self, token: str) -> AccessTokenClaims | None:
        """None for every rejection — bad signature, expired, malformed, revoked.
        Distinguishing them tells an attacker which part of a forgery to fix."""
