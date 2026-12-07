"""The refresh token travels only in an httpOnly cookie scoped to the auth
routes — never in a body script can read, never sent to any other path."""

from __future__ import annotations

from datetime import datetime

from fastapi import Request, Response

from synapseos.infra.config import Settings

REFRESH_COOKIE = "synapseos_refresh"
REFRESH_COOKIE_PATH = "/api/v1/auth"


class RefreshCookie:
    def __init__(self, settings: Settings) -> None:
        self._samesite = settings.AUTH_COOKIE_SAMESITE
        self._domain = settings.AUTH_COOKIE_DOMAIN
        # SameSite=None is refused by browsers without Secure.
        self._secure = settings.AUTH_COOKIE_SAMESITE == "none" or settings.is_production

    def set(self, response: Response, token: str, expires_at: datetime) -> None:
        response.set_cookie(
            REFRESH_COOKIE,
            token,
            expires=expires_at,
            path=REFRESH_COOKIE_PATH,
            domain=self._domain,
            secure=self._secure,
            httponly=True,
            samesite=self._samesite,
        )

    def clear(self, response: Response) -> None:
        response.delete_cookie(
            REFRESH_COOKIE,
            path=REFRESH_COOKIE_PATH,
            domain=self._domain,
            secure=self._secure,
            httponly=True,
            samesite=self._samesite,
        )

    @staticmethod
    def read(request: Request) -> str | None:
        return request.cookies.get(REFRESH_COOKIE) or None
