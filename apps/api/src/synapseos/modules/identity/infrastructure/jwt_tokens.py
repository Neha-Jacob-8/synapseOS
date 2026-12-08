"""HS256 access tokens, claim-for-claim compatible with the TypeScript
implementation, so tokens minted by either verify in the other."""

from __future__ import annotations

import hashlib
from datetime import UTC, datetime, timedelta

import jwt
import structlog

from synapseos.kernel import (
    AccessTokenClaims,
    AccessTokenVerifier,
    Role,
    UserId,
    is_role,
    is_uuid,
    new_id,
    utc_now,
)
from synapseos.modules.identity.application.ports import (
    AccessTokenDenylist,
    AuthTokenPolicy,
    IssuedAccessToken,
    TokenIssuer,
)

ISSUER = "synapseos"
AUDIENCE = "synapseos-api"

logger = structlog.get_logger("identity.tokens")


class JwtTokenIssuer(TokenIssuer):
    def __init__(self, secret: str, policy: AuthTokenPolicy) -> None:
        self._secret = secret
        self._policy = policy

    async def issue_access_token(
        self, *, user_id: UserId, role: Role, session_family_id: str, must_change_password: bool
    ) -> IssuedAccessToken:
        token_id = new_id()
        issued_at = utc_now()
        expires_at = issued_at + timedelta(seconds=self._policy.access_token_ttl_seconds)
        issued_ms = int(issued_at.timestamp() * 1000)
        payload = {
            "sub": user_id,
            "role": role,
            "jti": token_id,
            "sfi": session_family_id,
            "mcp": must_change_password,
            "ims": issued_ms,
            "iat": issued_ms // 1000,
            "exp": issued_ms // 1000 + self._policy.access_token_ttl_seconds,
            "aud": AUDIENCE,
            "iss": ISSUER,
        }
        token = jwt.encode(payload, self._secret, algorithm="HS256")
        return IssuedAccessToken(token=token, token_id=token_id, issued_at=issued_at, expires_at=expires_at)

    def digest_refresh_token(self, token: str) -> str:
        return hashlib.sha256(token.encode()).hexdigest()


class JwtAccessTokenVerifier(AccessTokenVerifier):
    def __init__(self, secret: str, denylist: AccessTokenDenylist) -> None:
        self._secret = secret
        self._denylist = denylist

    async def verify(self, token: str) -> AccessTokenClaims | None:
        try:
            payload = jwt.decode(
                token,
                self._secret,
                algorithms=["HS256"],
                audience=AUDIENCE,
                issuer=ISSUER,
                options={"require": ["exp", "sub"]},
            )
        except jwt.PyJWTError:
            return None

        sub, jti, sfi, ims, role = (payload.get(key) for key in ("sub", "jti", "sfi", "ims", "role"))
        if (
            not isinstance(jti, str)
            or not isinstance(sfi, str)
            or not isinstance(ims, int | float)
            or isinstance(ims, bool)
            or not is_uuid(sub)
            or not is_role(role)
        ):
            logger.warning("rejected_signed_token_with_unexpected_claims")
            return None

        claims = AccessTokenClaims(
            user_id=UserId(str(sub)),
            role=role,  # type: ignore[arg-type]  # narrowed by is_role above
            token_id=jti,
            session_family_id=sfi,
            must_change_password=payload.get("mcp") is True,
            issued_at=datetime.fromtimestamp(ims / 1000, UTC),
        )
        if await self._denylist.is_revoked(
            token_id=claims.token_id,
            session_family_id=claims.session_family_id,
            user_id=claims.user_id,
            issued_at=claims.issued_at,
        ):
            return None
        return claims
