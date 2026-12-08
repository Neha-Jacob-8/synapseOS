"""Builds the identity module from its adapters. The only place that knows
which implementation backs which port."""

from __future__ import annotations

from dataclasses import dataclass

from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.kernel import AccessPolicy, AccessTokenVerifier, AuditTrail, Clock, SubjectDirectory
from synapseos.modules.identity.application.password_strategy import PasswordStrategy
from synapseos.modules.identity.application.ports import AuthTokenPolicy, IdentityRepository, PasswordHasher
from synapseos.modules.identity.application.services import RevocationService, SessionIssuer
from synapseos.modules.identity.application.use_cases import (
    ChangePassword,
    CreateAccount,
    ListAccounts,
    LogIn,
    LogOut,
    RefreshSession,
    ResetCredential,
    SetAccountStatus,
)
from synapseos.modules.identity.infrastructure.argon2_hasher import (
    PRODUCTION_PARAMS,
    TEST_PARAMS,
    Argon2PasswordHasher,
    CryptoSecretGenerator,
)
from synapseos.modules.identity.infrastructure.jwt_tokens import JwtAccessTokenVerifier, JwtTokenIssuer
from synapseos.modules.identity.infrastructure.redis_denylist import RedisAccessTokenDenylist
from synapseos.modules.identity.infrastructure.repositories import (
    SqlIdentityRepository,
    SqlPasswordCredentialRepository,
    SqlSessionRepository,
    SqlSubjectDirectory,
)


@dataclass(frozen=True, slots=True)
class IdentityServices:
    verifier: AccessTokenVerifier
    subject_directory: SubjectDirectory
    identities: IdentityRepository
    hasher: PasswordHasher
    log_in: LogIn
    refresh_session: RefreshSession
    log_out: LogOut
    change_password: ChangePassword
    create_account: CreateAccount
    list_accounts: ListAccounts
    set_account_status: SetAccountStatus
    reset_credential: ResetCredential


def build_identity(
    *,
    settings: Settings,
    db: AsyncEngine,
    redis: Redis,
    clock: Clock,
    audit: AuditTrail,
    policy: AccessPolicy,
) -> IdentityServices:
    token_policy = AuthTokenPolicy(
        access_token_ttl_seconds=settings.ACCESS_TOKEN_TTL_SECONDS,
        refresh_token_ttl_days=settings.REFRESH_TOKEN_TTL_DAYS,
        temporary_password_ttl_hours=settings.TEMPORARY_PASSWORD_TTL_HOURS,
    )
    identities = SqlIdentityRepository(db)
    credentials = SqlPasswordCredentialRepository(db)
    sessions = SqlSessionRepository(db)
    hasher = Argon2PasswordHasher(TEST_PARAMS if settings.is_test else PRODUCTION_PARAMS)
    secrets = CryptoSecretGenerator()
    denylist = RedisAccessTokenDenylist(redis)
    tokens = JwtTokenIssuer(settings.JWT_SECRET, token_policy)
    issuer = SessionIssuer(sessions, tokens, secrets, token_policy, clock)
    revocation = RevocationService(sessions, denylist, token_policy, clock)

    return IdentityServices(
        verifier=JwtAccessTokenVerifier(settings.JWT_SECRET, denylist),
        subject_directory=SqlSubjectDirectory(db),
        identities=identities,
        hasher=hasher,
        log_in=LogIn(PasswordStrategy(identities, credentials, hasher, clock), credentials, issuer),
        refresh_session=RefreshSession(
            sessions, identities, credentials, issuer, tokens, revocation, audit, clock
        ),
        log_out=LogOut(sessions, tokens, denylist, revocation, clock),
        change_password=ChangePassword(identities, credentials, hasher, issuer, revocation, audit, clock),
        create_account=CreateAccount(identities, hasher, secrets, policy, token_policy, audit, clock),
        list_accounts=ListAccounts(identities, policy),
        set_account_status=SetAccountStatus(identities, policy, revocation, audit, clock),
        reset_credential=ResetCredential(
            identities, credentials, hasher, secrets, policy, token_policy, revocation, audit, clock
        ),
    )
