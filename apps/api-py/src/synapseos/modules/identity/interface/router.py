"""`/auth` and `/accounts`."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Body, Request, Response, status
from fastapi.responses import JSONResponse

from synapseos.infra.http.auth import CurrentActor, CurrentClaims, container_of, route_policy
from synapseos.infra.http.problems import problem_for
from synapseos.kernel import (
    DomainError,
    NotFoundError,
    UnauthorizedError,
    UserId,
    ValidationError,
    is_uuid,
    iso,
)
from synapseos.modules.identity.application.services import IssuedSession
from synapseos.modules.identity.domain import Identity
from synapseos.modules.identity.interface.refresh_cookie import RefreshCookie
from synapseos.modules.identity.interface.schemas import (
    AccountResponse,
    ActorResponse,
    ChangePasswordDto,
    CreateAccountDto,
    LogInDto,
    LogOutDto,
    SessionResponse,
    TemporaryCredentialResponse,
)

auth_router = APIRouter(prefix="/auth", tags=["auth"])
accounts_router = APIRouter(prefix="/accounts", tags=["accounts"])


def _cookie(request: Request) -> RefreshCookie:
    return RefreshCookie(container_of(request).settings)


def _actor_response(request: Request, identity: Identity) -> ActorResponse:
    return ActorResponse(
        id=identity.id,
        email=identity.email.value,
        displayName=identity.display_name,
        role=identity.role,
        status=identity.status,
        capabilities=list(container_of(request).access_policy.capabilities_of(identity.role)),
    )


def _session_response(
    request: Request, identity: Identity, session: IssuedSession, must_change_password: bool
) -> SessionResponse:
    return SessionResponse(
        accessToken=session.access_token,
        accessTokenExpiresAt=iso(session.access_token_expires_at),
        mustChangePassword=must_change_password,
        user=_actor_response(request, identity),
    )


def _user_id(value: str) -> UserId:
    if not is_uuid(value):
        raise ValidationError("userId must be a UUID", "request.invalid_user_id")
    return UserId(value)


# ── /auth ─────────────────────────────────────────────────────────────────


@auth_router.post(
    "/login",
    operation_id="Auth_login",
    summary="Exchange credentials for a session",
    description=(
        "Returns an access token in the body and sets an httpOnly refresh cookie. A user with an "
        "outstanding temporary password still receives a session — `mustChangePassword` is true and "
        "every other endpoint returns 412 until the password is rotated."
    ),
    responses={401: {"description": "Invalid credentials. Identical for every cause."}},
)
@route_policy(public=True, rate_limit="login")
async def login(request: Request, response: Response, body: LogInDto) -> SessionResponse:
    result = await container_of(request).identity.log_in(body.email, body.password)
    _cookie(request).set(response, result.session.refresh_token, result.session.refresh_token_expires_at)
    return _session_response(request, result.identity, result.session, result.must_change_password)


@auth_router.post(
    "/refresh",
    operation_id="Auth_refresh",
    summary="Rotate the session",
    description=(
        "Consumes the refresh cookie and issues a new pair. Refresh tokens are single-use: presenting "
        "one twice is treated as a leak and revokes every session in that lineage."
    ),
    response_model=SessionResponse,
)
@route_policy(public=True, rate_limit="session")
async def refresh(request: Request, response: Response) -> SessionResponse | JSONResponse:
    cookie = _cookie(request)
    try:
        token = cookie.read(request)
        if token is None:
            raise UnauthorizedError("Session is no longer valid", "auth.session_invalid")
        result = await container_of(request).identity.refresh_session(token)
    except DomainError as error:
        # A dead cookie is cleared, so the browser stops presenting it.
        failure = problem_for(request, error)
        cookie.clear(failure)
        return failure
    cookie.set(response, result.session.refresh_token, result.session.refresh_token_expires_at)
    return _session_response(request, result.identity, result.session, result.must_change_password)


@auth_router.post(
    "/logout",
    operation_id="Auth_logout",
    summary="End the session",
    description="Revokes the refresh lineage and denylists the access token. Always succeeds.",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
@route_policy(allow_during_password_rotation=True)
async def logout(
    request: Request, claims: CurrentClaims, body: Annotated[LogOutDto | None, Body()] = None
) -> Response:
    cookie = _cookie(request)
    await container_of(request).identity.log_out(
        user_id=claims.user_id,
        session_family_id=claims.session_family_id,
        token_id=claims.token_id,
        refresh_token=cookie.read(request),
        everywhere=body.everywhere if body else False,
    )
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    cookie.clear(response)
    return response


@auth_router.post(
    "/password",
    operation_id="Auth_password",
    summary="Change your own password",
    description=(
        "Completes a forced rotation, or is used voluntarily. Every existing session is revoked and a "
        "fresh pair is returned, so the caller stays signed in here and nowhere else."
    ),
    responses={
        401: {"description": "Current password is incorrect."},
        400: {"description": "New password fails the strength policy."},
    },
)
@route_policy(allow_during_password_rotation=True)
async def change_password(
    request: Request, response: Response, actor: CurrentActor, body: ChangePasswordDto
) -> SessionResponse:
    identity_services = container_of(request).identity
    session = await identity_services.change_password(
        user_id=actor.user_id, current_password=body.currentPassword, new_password=body.newPassword
    )
    _cookie(request).set(response, session.refresh_token, session.refresh_token_expires_at)
    identity = await identity_services.identities.find_by_id(actor.user_id)
    if identity is None:
        raise NotFoundError("Account", "identity.not_found")
    return _session_response(request, identity, session, False)


@auth_router.get(
    "/me",
    operation_id="Auth_me",
    summary="The current user and their capabilities",
    description=(
        "Capabilities are returned explicitly so the frontend never has to infer permissions from the "
        "role name — Admin and HR hold disjoint sets, not nested ones (§1.2)."
    ),
)
async def me(request: Request, actor: CurrentActor) -> ActorResponse:
    identity = await container_of(request).identity.identities.find_by_id(actor.user_id)
    if identity is None:
        raise NotFoundError("Account", "identity.not_found")
    return _actor_response(request, identity)


# ── /accounts ─────────────────────────────────────────────────────────────


@accounts_router.post(
    "",
    operation_id="Accounts_create",
    summary="Provision an account",
    description=(
        "Admin creates HR accounts; HR creates employee accounts. The temporary password is returned "
        "once and never again."
    ),
    status_code=status.HTTP_201_CREATED,
    responses={
        403: {"description": "You may not create accounts of that role."},
        409: {"description": "That email is already registered."},
    },
)
async def create_account(
    request: Request, actor: CurrentActor, body: CreateAccountDto
) -> TemporaryCredentialResponse:
    created = await container_of(request).identity.create_account(
        actor=actor, email=body.email, display_name=body.displayName, role=body.role
    )
    return TemporaryCredentialResponse(
        userId=created.user_id,
        temporaryPassword=created.temporary_password,
        expiresAt=iso(created.expires_at),
    )


@accounts_router.get(
    "",
    operation_id="Accounts_list",
    summary="List the accounts you manage",
    description=(
        "Admin sees HR accounts, HR sees employees. This is account METADATA only — reading an "
        "employee's workspace content is a separate, audited operation."
    ),
)
async def list_accounts(request: Request, actor: CurrentActor) -> list[AccountResponse]:
    accounts = await container_of(request).identity.list_accounts(actor)
    return [
        AccountResponse(
            id=identity.id,
            email=identity.email.value,
            displayName=identity.display_name,
            role=identity.role,
            status=identity.status,
            createdAt=iso(identity.created_at),
            deactivatedAt=iso(identity.deactivated_at) if identity.deactivated_at else None,
        )
        for identity in accounts
    ]


@accounts_router.post(
    "/{userId}/activate",
    operation_id="Accounts_activate",
    summary="Reactivate an account",
    description="Does not restore previously revoked sessions — the user logs in again.",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses={404: {"description": "No such account, or not one you manage."}},
)
async def activate(request: Request, actor: CurrentActor, userId: str) -> Response:
    await container_of(request).identity.set_account_status(
        actor=actor, target_user_id=_user_id(userId), active=True
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@accounts_router.post(
    "/{userId}/deactivate",
    operation_id="Accounts_deactivate",
    summary="Deactivate an account",
    description=(
        "Revokes every session and denylists outstanding access tokens, so access ends immediately "
        "rather than at the next token expiry. Data is retained."
    ),
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
    responses={412: {"description": "An account cannot deactivate itself."}},
)
async def deactivate(request: Request, actor: CurrentActor, userId: str) -> Response:
    await container_of(request).identity.set_account_status(
        actor=actor, target_user_id=_user_id(userId), active=False
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@accounts_router.post(
    "/{userId}/credential-reset",
    operation_id="Accounts_reset",
    summary="Issue a new temporary password",
    description=(
        "Ends every live session for that account, so a reset prompted by a suspected compromise "
        "ejects whoever is already in."
    ),
)
async def reset_credential(request: Request, actor: CurrentActor, userId: str) -> TemporaryCredentialResponse:
    reset = await container_of(request).identity.reset_credential(
        actor=actor, target_user_id=_user_id(userId)
    )
    return TemporaryCredentialResponse(
        userId=reset.user_id, temporaryPassword=reset.temporary_password, expiresAt=iso(reset.expires_at)
    )
