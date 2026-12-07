"""Argon2id password hashing, and the secrets the module hands out.

Hashes are PHC strings (`$argon2id$v=19$m=…,t=…,p=…$salt$hash`), so every
hash the TypeScript implementation stored verifies here unchanged.
"""

from __future__ import annotations

import asyncio
import secrets
from dataclasses import dataclass

import structlog
from argon2 import PasswordHasher as Argon2
from argon2 import Type
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

from synapseos.modules.identity.application.ports import PasswordHasher, SecretGenerator

logger = structlog.get_logger("identity.hasher")


@dataclass(frozen=True, slots=True)
class Argon2Params:
    memory_cost: int  # KiB
    time_cost: int
    parallelism: int


# OWASP's Argon2id baseline: 19 MiB, 2 iterations, 1 lane.
PRODUCTION_PARAMS = Argon2Params(memory_cost=19_456, time_cost=2, parallelism=1)
# Tests hash hundreds of passwords; production cost would add minutes.
TEST_PARAMS = Argon2Params(memory_cost=512, time_cost=1, parallelism=1)


class Argon2PasswordHasher(PasswordHasher):
    def __init__(self, params: Argon2Params) -> None:
        self._params = params
        self._argon2 = Argon2(
            time_cost=params.time_cost,
            memory_cost=params.memory_cost,
            parallelism=params.parallelism,
            hash_len=32,
            salt_len=16,
            type=Type.ID,
        )

    # Hashing is deliberately expensive CPU work: off the event loop.
    async def hash(self, plaintext: str) -> str:
        return await asyncio.to_thread(self._argon2.hash, plaintext)

    async def verify(self, hash: str, plaintext: str) -> bool:
        try:
            return await asyncio.to_thread(self._argon2.verify, hash, plaintext)
        except VerifyMismatchError:
            return False
        except (VerificationError, InvalidHashError):
            logger.warning("password_verification_failed_on_malformed_hash")
            return False

    def needs_rehash(self, hash: str) -> bool:
        parsed = _parse_phc(hash)
        if parsed is None:
            return False
        algorithm, memory, time, parallelism = parsed
        return (
            algorithm != "argon2id"
            or memory < self._params.memory_cost
            or time < self._params.time_cost
            or parallelism != self._params.parallelism
        )


def _parse_phc(value: str) -> tuple[str, int, int, int] | None:
    parts = value.split("$")
    if len(parts) < 6:
        return None
    params: dict[str, int] = {}
    for pair in parts[3].split(","):
        key, _, raw = pair.partition("=")
        if not raw.isdigit():
            return None
        params[key] = int(raw)
    if not {"m", "t", "p"} <= params.keys():
        return None
    return parts[1], params["m"], params["t"], params["p"]


class CryptoSecretGenerator(SecretGenerator):
    # No 0/O, 1/l/I: a temporary password is retyped from a screen.
    _READABLE = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"

    def token(self) -> str:
        return secrets.token_urlsafe(32)

    def temporary_password(self) -> str:
        raw = "".join(secrets.choice(self._READABLE) for _ in range(16))
        return "-".join(raw[index : index + 4] for index in range(0, 16, 4))
