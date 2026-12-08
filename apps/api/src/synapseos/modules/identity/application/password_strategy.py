"""Password authentication (§3.5).

Two properties are load-bearing: EVERY failure raises the same error, and a
hash verification runs even when the account does not exist — skipping it
makes "no such user" measurably faster, the same oracle by another route.
"""

from __future__ import annotations

import secrets

from synapseos.kernel import Clock, DomainError, UnauthorizedError
from synapseos.modules.identity.application.ports import (
    AuthenticationStrategy,
    IdentityRepository,
    PasswordCredentialRepository,
    PasswordHasher,
)
from synapseos.modules.identity.domain import Email, Identity


class PasswordStrategy(AuthenticationStrategy):
    def __init__(
        self,
        identities: IdentityRepository,
        credentials: PasswordCredentialRepository,
        hasher: PasswordHasher,
        clock: Clock,
    ) -> None:
        self._identities = identities
        self._credentials = credentials
        self._hasher = hasher
        self._clock = clock
        self._decoy_hash: str | None = None

    async def authenticate(self, email: str, password: str) -> Identity:
        def rejected() -> UnauthorizedError:
            return UnauthorizedError("Invalid email or password", "auth.invalid_credentials")

        try:
            address = Email.create(email)
        except DomainError:
            await self._burn_time(password)
            raise rejected() from None

        identity = await self._identities.find_by_email(address)
        credential = None if identity is None else await self._credentials.find_by_identity_id(identity.id)
        if identity is None or credential is None:
            await self._burn_time(password)
            raise rejected()

        # Verify before checking account state, so a deactivated account and a
        # wrong password cost the same.
        if not await self._hasher.verify(credential.hash, password):
            raise rejected()
        if not identity.can_authenticate or credential.is_expired(self._clock.now()):
            raise rejected()

        # Raised cost parameters migrate users at their next login — the only
        # moment the plaintext exists.
        if self._hasher.needs_rehash(credential.hash):
            credential.restamp(await self._hasher.hash(password))
            await self._credentials.save(credential)

        return identity

    async def _burn_time(self, plaintext: str) -> None:
        if self._decoy_hash is None:
            self._decoy_hash = await self._hasher.hash(f"decoy:{secrets.token_hex(8)}")
        await self._hasher.verify(self._decoy_hash, plaintext)
