"""Access-token denylist in Redis. Same keys and value format as before, so
a revocation made by either implementation is honoured by the other."""

from __future__ import annotations

import contextlib
from datetime import datetime

import structlog
from redis.asyncio import Redis

from synapseos.kernel import UserId, utc_now
from synapseos.modules.identity.application.ports import AccessTokenDenylist

logger = structlog.get_logger("identity.denylist")


def _ms(value: datetime) -> int:
    return round(value.timestamp() * 1000)


class RedisAccessTokenDenylist(AccessTokenDenylist):
    def __init__(self, redis: Redis) -> None:
        self._redis = redis

    async def revoke_token(self, token_id: str, not_after: datetime) -> None:
        await self._set(f"denylist:token:{token_id}", "1", not_after)

    async def revoke_family_before(
        self, session_family_id: str, cutoff: datetime, not_after: datetime
    ) -> None:
        await self._set_watermark(f"denylist:family:{session_family_id}", cutoff, not_after)

    async def revoke_user_before(self, user_id: UserId, cutoff: datetime, not_after: datetime) -> None:
        await self._set_watermark(f"denylist:user:{user_id}", cutoff, not_after)

    async def is_revoked(
        self, *, token_id: str, session_family_id: str, user_id: UserId, issued_at: datetime
    ) -> bool:
        token, family, user = await self._redis.mget(
            f"denylist:token:{token_id}", f"denylist:family:{session_family_id}", f"denylist:user:{user_id}"
        )
        if token is not None:
            return True
        issued_ms = _ms(issued_at)
        return self._is_before(family, issued_ms) or self._is_before(user, issued_ms)

    @staticmethod
    def _is_before(watermark: bytes | str | None, issued_ms: int) -> bool:
        if watermark is None:
            return False
        try:
            return issued_ms < float(watermark)
        except ValueError:
            # Fail closed: an unreadable watermark denies.
            logger.error("unparseable_denylist_watermark", watermark=str(watermark))
            return True

    async def _set_watermark(self, key: str, cutoff: datetime, not_after: datetime) -> None:
        # Watermarks only move forward: a late, older revocation must not
        # re-admit tokens a newer one rejected.
        previous = await self._redis.get(key)
        effective = _ms(cutoff)
        if previous is not None:
            with contextlib.suppress(ValueError):
                effective = max(int(float(previous)), effective)
        await self._set(key, str(effective), not_after)

    async def _set(self, key: str, value: str, not_after: datetime) -> None:
        ttl_ms = _ms(not_after) - _ms(utc_now())
        if ttl_ms > 0:
            await self._redis.set(key, value, px=ttl_ms)
