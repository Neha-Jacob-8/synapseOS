"""Identity use cases: sessions, password changes and account management."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta

import structlog

from synapseos.kernel import (
    AccessPolicy,
    AuditRecord,
    AuditTrail,
    AuthenticatedActor,
    Clock,
    ConflictError,
    ForbiddenError,
    NotFoundError,
    Role,
    UnauthorizedError,
    UserId,
    ValidationError,
    new_id,
)
from synapseos.modules.identity.application.ports import (
    AccessTokenDenylist,
    AuthenticationStrategy,
    AuthTokenPolicy,
    IdentityRepository,
    PasswordCredentialRepository,
    PasswordHasher,
    SecretGenerator,
    SessionRepository,
    TokenIssuer,
)
from synapseos.modules.identity.application.services import IssuedSession, RevocationService, SessionIssuer
from synapseos.modules.identity.domain import Email, Identity, PasswordCredential, PasswordPolicy, Session

logger = structlog.get_logger("identity")


def _account_not_found() -> NotFoundError:
    return NotFoundError("Account", "identity.not_found")


@dataclass(frozen=True, slots=True)
class AuthenticatedSession:
    identity: Identity
    session: IssuedSession
    must_change_password: bool


async def _record_quietly(audit: AuditTrail, entry: AuditRecord) -> None:
    """For actions that already took effect: log a failed audit write, never unwind."""
    try:
        await audit.record(entry)
    except Exception:
        logger.exception("audit_write_failed", action=entry.action)


class LogIn:
    def __init__(
        self,
        strategy: AuthenticationStrategy,
        credentials: PasswordCredentialRepository,
        issuer: SessionIssuer,
    ) -> None:
        self._strategy = strategy
        self._credentials = credentials
        self._issuer = issuer

    async def __call__(self, email: str, password: str) -> AuthenticatedSession:
        identity = await self._strategy.authenticate(email, password)
        credential = await self._credentials.find_by_identity_id(identity.id)
        must_change = credential.must_change_password if credential else False
        return AuthenticatedSession(identity, await self._issuer.begin(identity, must_change), must_change)


class RefreshSession:
    def __init__(
        self,
        sessions: SessionRepository,
        identities: IdentityRepository,
        credentials: PasswordCredentialRepository,
        issuer: SessionIssuer,
        tokens: TokenIssuer,
        revocation: RevocationService,
        audit: AuditTrail,
        clock: Clock,
    ) -> None:
        self._sessions = sessions
        self._identities = identities
        self._credentials = credentials
        self._issuer = issuer
        self._tokens = tokens
        self._revocation = revocation
        self._audit = audit
        self._clock = clock

    async def __call__(self, refresh_token: str) -> AuthenticatedSession:
        def rejected() -> UnauthorizedError:
            return UnauthorizedError("Session is no longer valid", "auth.session_invalid")

        now = self._clock.now()
        session = await self._sessions.find_by_refresh_token_hash(
            self._tokens.digest_refresh_token(refresh_token)
        )
        if session is None:
            raise rejected()

        reason = session.unusable_reason(now)
        if reason == "REUSED" and session.may_retry(now):
            retried = await self._retry(session)
            if retried is not None:
                logger.info("refresh_retried_within_window", family_id=session.family_id)
                return retried
        if reason is not None:
            if reason == "REUSED":
                # Two parties hold the same token. The attacker may hold any
                # descendant, so the whole lineage goes.
                logger.warning(
                    "refresh_token_reuse_detected",
                    family_id=session.family_id,
                    identity_id=session.identity_id,
                )
                await self._revocation.revoke_family(session.family_id)
                await _record_quietly(
                    self._audit,
                    AuditRecord(
                        "SESSION_REUSE_DETECTED",
                        session.identity_id,
                        session.identity_id,
                        {"familyId": session.family_id},
                    ),
                )
            raise rejected()

        identity = await self._identities.find_by_id(session.identity_id)
        if identity is None or not identity.can_authenticate:
            await self._sessions.revoke_family(session.family_id, now)
            raise rejected()

        must_change = await self._must_change(identity)
        return AuthenticatedSession(
            identity, await self._issuer.rotate(identity, session, must_change), must_change
        )

    async def _must_change(self, identity: Identity) -> bool:
        credential = await self._credentials.find_by_identity_id(identity.id)
        return credential.must_change_password if credential else False

    async def _retry(self, retired: Session) -> AuthenticatedSession | None:
        identity = await self._identities.find_by_id(retired.identity_id)
        if identity is None or not identity.can_authenticate:
            return None
        must_change = await self._must_change(identity)
        issued = await self._issuer.retry(identity, retired, must_change)
        return None if issued is None else AuthenticatedSession(identity, issued, must_change)


class LogOut:
    def __init__(
        self,
        sessions: SessionRepository,
        tokens: TokenIssuer,
        denylist: AccessTokenDenylist,
        revocation: RevocationService,
        clock: Clock,
    ) -> None:
        self._sessions = sessions
        self._tokens = tokens
        self._denylist = denylist
        self._revocation = revocation
        self._clock = clock

    async def __call__(
        self,
        *,
        user_id: UserId,
        session_family_id: str,
        token_id: str,
        refresh_token: str | None = None,
        everywhere: bool = False,
    ) -> None:
        if everywhere:
            await self._revocation.revoke_user(user_id)
            return

        await self._revocation.revoke_family(session_family_id)
        await self._denylist.revoke_token(token_id, self._clock.now() + timedelta(hours=1))

        # The cookie may belong to a different lineage than the bearer token
        # (two tabs, one stale). End that one too.
        if refresh_token is not None:
            session = await self._sessions.find_by_refresh_token_hash(
                self._tokens.digest_refresh_token(refresh_token)
            )
            if session is not None and session.family_id != session_family_id:
                await self._revocation.revoke_family(session.family_id)


class ChangePassword:
    def __init__(
        self,
        identities: IdentityRepository,
        credentials: PasswordCredentialRepository,
        hasher: PasswordHasher,
        issuer: SessionIssuer,
        revocation: RevocationService,
        audit: AuditTrail,
        clock: Clock,
    ) -> None:
        self._identities = identities
        self._credentials = credentials
        self._hasher = hasher
        self._issuer = issuer
        self._revocation = revocation
        self._audit = audit
        self._clock = clock

    async def __call__(self, *, user_id: UserId, current_password: str, new_password: str) -> IssuedSession:
        identity = await self._identities.find_by_id(user_id)
        credential = await self._credentials.find_by_identity_id(user_id)
        if identity is None or credential is None:
            raise _account_not_found()

        # Required even for a forced rotation: a stolen access token alone must
        # not be enough to take the account over.
        if not await self._hasher.verify(credential.hash, current_password):
            raise UnauthorizedError("Current password is incorrect", "identity.invalid_current_password")

        PasswordPolicy.validate(new_password)

        if await self._hasher.verify(credential.hash, new_password):
            raise ValidationError(
                "New password must be different from the current one", "identity.password_unchanged"
            )

        credential.replace_with(await self._hasher.hash(new_password), self._clock.now())
        await self._credentials.save(credential)

        if identity.status == "PENDING":
            identity.activate()
            await self._identities.save(identity)

        # Everywhere else is signed out; the pair issued below survives because
        # it is minted after the watermark.
        await self._revocation.revoke_user(identity.id)
        await _record_quietly(self._audit, AuditRecord("PASSWORD_CHANGED", identity.id, identity.id))

        return await self._issuer.begin(identity, False)


@dataclass(frozen=True, slots=True)
class TemporaryCredential:
    user_id: UserId
    temporary_password: str
    expires_at: datetime


def _temporary_expiry(now: datetime, policy: AuthTokenPolicy) -> datetime:
    return now + timedelta(hours=policy.temporary_password_ttl_hours)


class CreateAccount:
    def __init__(
        self,
        identities: IdentityRepository,
        hasher: PasswordHasher,
        secrets: SecretGenerator,
        policy: AccessPolicy,
        token_policy: AuthTokenPolicy,
        audit: AuditTrail,
        clock: Clock,
    ) -> None:
        self._identities = identities
        self._hasher = hasher
        self._secrets = secrets
        self._policy = policy
        self._token_policy = token_policy
        self._audit = audit
        self._clock = clock

    async def __call__(
        self, *, actor: AuthenticatedActor, email: str, display_name: str, role: Role
    ) -> TemporaryCredential:
        if role not in self._policy.manageable_roles(actor):
            raise ForbiddenError(
                f"You may not create {role} accounts", "identity.role_not_manageable", {"role": role}
            )

        address = Email.create(email)
        if await self._identities.find_by_email(address) is not None:
            raise ConflictError("An account with that email already exists", "identity.email_taken")

        now = self._clock.now()
        identity = Identity.provision(
            id=UserId(new_id()),
            email=address,
            display_name=display_name,
            role=role,
            created_by_id=actor.user_id,
            now=now,
        )
        temporary_password = self._secrets.temporary_password()
        expires_at = _temporary_expiry(now, self._token_policy)
        credential = PasswordCredential.issue_temporary(
            identity_id=identity.id,
            hash=await self._hasher.hash(temporary_password),
            expires_at=expires_at,
            now=now,
        )
        await self._identities.create_with_credential(identity, credential)
        await self._audit.record(AuditRecord("ACCOUNT_CREATED", actor.user_id, identity.id, {"role": role}))
        return TemporaryCredential(identity.id, temporary_password, expires_at)


class ListAccounts:
    def __init__(self, identities: IdentityRepository, policy: AccessPolicy) -> None:
        self._identities = identities
        self._policy = policy

    async def __call__(self, actor: AuthenticatedActor) -> list[Identity]:
        roles = self._policy.manageable_roles(actor)
        # An employee manages nobody: an empty list, not a 403.
        return await self._identities.list_by_roles(roles) if roles else []


class SetAccountStatus:
    def __init__(
        self,
        identities: IdentityRepository,
        policy: AccessPolicy,
        revocation: RevocationService,
        audit: AuditTrail,
        clock: Clock,
    ) -> None:
        self._identities = identities
        self._policy = policy
        self._revocation = revocation
        self._audit = audit
        self._clock = clock

    async def __call__(self, *, actor: AuthenticatedActor, target_user_id: UserId, active: bool) -> None:
        Identity.assert_not_self(actor.user_id, target_user_id)

        target = await self._identities.find_by_id(target_user_id)
        # Not-yours and not-there answer the same.
        if target is None or target.role not in self._policy.manageable_roles(actor):
            raise _account_not_found()

        if active:
            target.activate()
        else:
            target.deactivate(self._clock.now())
        await self._identities.save(target)

        if not active:
            # Access ends now, not at the next token expiry.
            await self._revocation.revoke_user(target.id)

        await self._audit.record(
            AuditRecord("ACCOUNT_ACTIVATED" if active else "ACCOUNT_DEACTIVATED", actor.user_id, target.id)
        )


class ResetCredential:
    def __init__(
        self,
        identities: IdentityRepository,
        credentials: PasswordCredentialRepository,
        hasher: PasswordHasher,
        secrets: SecretGenerator,
        policy: AccessPolicy,
        token_policy: AuthTokenPolicy,
        revocation: RevocationService,
        audit: AuditTrail,
        clock: Clock,
    ) -> None:
        self._identities = identities
        self._credentials = credentials
        self._hasher = hasher
        self._secrets = secrets
        self._policy = policy
        self._token_policy = token_policy
        self._revocation = revocation
        self._audit = audit
        self._clock = clock

    async def __call__(self, *, actor: AuthenticatedActor, target_user_id: UserId) -> TemporaryCredential:
        if not self._policy.can(actor, "account_credential:reset"):
            raise ForbiddenError("You may not reset credentials", "identity.reset_forbidden")

        target = await self._identities.find_by_id(target_user_id)
        if target is None or target.role not in self._policy.manageable_roles(actor):
            raise _account_not_found()

        now = self._clock.now()
        temporary_password = self._secrets.temporary_password()
        expires_at = _temporary_expiry(now, self._token_policy)
        await self._credentials.save(
            PasswordCredential.issue_temporary(
                identity_id=target.id,
                hash=await self._hasher.hash(temporary_password),
                expires_at=expires_at,
                now=now,
            )
        )
        # A reset is prompted by a suspected compromise: eject whoever is in.
        await self._revocation.revoke_user(target.id)
        await self._audit.record(AuditRecord("CREDENTIAL_RESET", actor.user_id, target.id))
        return TemporaryCredential(target.id, temporary_password, expires_at)
