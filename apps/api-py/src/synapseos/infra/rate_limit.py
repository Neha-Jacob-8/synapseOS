"""Fixed-window request budgets in Redis.

Same buckets, limits and keys as before. The login budget is per
(address, email) pair, so guessing one account's password is slowed without
locking a shared office IP out of everyone else's sign-in.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Final, Literal

import structlog
from redis.asyncio import Redis

from synapseos.kernel import RateLimitedError

RateLimitBucket = Literal["default", "login", "session", "model"]


@dataclass(frozen=True, slots=True)
class Budget:
    limit: int
    window_seconds: int


RATE_LIMITS: Final[dict[RateLimitBucket, Budget]] = {
    "default": Budget(600, 60),
    "login": Budget(10, 60),
    "session": Budget(60, 60),
    # Every call costs real money at the model provider.
    "model": Budget(20, 60),
}

logger = structlog.get_logger("rate_limit")


class RateLimiter:
    def __init__(self, redis: Redis, *, enabled: bool) -> None:
        self._redis = redis
        self._enabled = enabled

    async def check(self, bucket: RateLimitBucket, subject: str) -> None:
        if not self._enabled:
            return
        budget = RATE_LIMITS[bucket]
        window = int(time.time() // budget.window_seconds)
        key = f"ratelimit:{bucket}:{subject}:{window}"
        try:
            async with self._redis.pipeline(transaction=True) as pipe:
                pipe.incr(key)
                pipe.expire(key, budget.window_seconds + 1)
                count, _ = await pipe.execute()
        except Exception:
            # Fail open: an unavailable limiter must not take the API down.
            logger.warning("rate_limiter_unavailable", bucket=bucket, exc_info=True)
            return

        if int(count) > budget.limit:
            retry_after = budget.window_seconds - int(time.time()) % budget.window_seconds
            raise RateLimitedError(
                "Too many sign-in attempts. Wait a minute and try again."
                if bucket == "login"
                else "Too many requests. Slow down and try again shortly.",
                f"rate_limited.{bucket}",
                {"retryAfterSeconds": retry_after},
            )
