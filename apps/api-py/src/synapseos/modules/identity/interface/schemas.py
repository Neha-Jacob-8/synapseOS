"""Request and response bodies. Names and fields match the published contract."""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import Field, StrictBool, StringConstraints

from synapseos.infra.http.validation import EmailField, RequestBody, ResponseBody

_MAX_PASSWORD = 128
_MIN_PASSWORD = 12


class LogInDto(RequestBody):
    email: EmailField = Field(examples=["priya@example.com"])
    password: Annotated[str, StringConstraints(max_length=_MAX_PASSWORD)] = Field(
        description="Plaintext password. Never logged."
    )


class ChangePasswordDto(RequestBody):
    currentPassword: Annotated[str, StringConstraints(max_length=_MAX_PASSWORD)] = Field(
        description="The password being replaced. Required even for a forced rotation."
    )
    newPassword: Annotated[str, StringConstraints(min_length=_MIN_PASSWORD, max_length=_MAX_PASSWORD)]


class LogOutDto(RequestBody):
    everywhere: StrictBool = Field(default=False, description="Sign out of every device, not just this one.")


class CreateAccountDto(RequestBody):
    email: EmailField = Field(examples=["priya@example.com"])
    displayName: Annotated[str, StringConstraints(min_length=1, max_length=120)] = Field(
        examples=["Priya Raman"]
    )
    # No ADMIN: there is no route to mint one.
    role: Literal["HR", "EMPLOYEE"]


class ActorResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    email: str
    displayName: str
    role: Literal["ADMIN", "HR", "EMPLOYEE"]
    status: Literal["PENDING", "ACTIVE", "DEACTIVATED"]
    capabilities: list[str] = Field(
        description=(
            "Capabilities granted to this role. Drive menu visibility from this list rather than from "
            "the role name — the two axes of authority do not form a hierarchy (§1.2)."
        )
    )


class SessionResponse(ResponseBody):
    accessToken: str = Field(description="Bearer token. Hold in memory only — never localStorage (§2.5).")
    accessTokenExpiresAt: str = Field(json_schema_extra={"format": "date-time"})
    mustChangePassword: bool = Field(
        description=(
            "When true, every endpoint except password change and logout returns 412 with code "
            "`auth.password_change_required` until the password is rotated."
        )
    )
    user: ActorResponse


class TemporaryCredentialResponse(ResponseBody):
    userId: str = Field(json_schema_extra={"format": "uuid"})
    temporaryPassword: str = Field(
        description=(
            "Shown exactly once. It is stored only as an Argon2id hash, so it cannot be retrieved "
            "again — a lost temporary password needs a fresh reset. Deliver it out of band."
        )
    )
    expiresAt: str = Field(json_schema_extra={"format": "date-time"})


class AccountResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    email: str
    displayName: str
    role: Literal["ADMIN", "HR", "EMPLOYEE"]
    status: Literal["PENDING", "ACTIVE", "DEACTIVATED"]
    createdAt: str = Field(json_schema_extra={"format": "date-time"})
    deactivatedAt: str | None = Field(json_schema_extra={"format": "date-time"})
