"""`/audit` — Admin's view of the accountability trail."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Query, Request
from pydantic import Field

from synapseos.infra.http.auth import container_of, route_policy
from synapseos.infra.http.validation import ResponseBody
from synapseos.kernel import UserId, ValidationError, is_uuid, iso
from synapseos.modules.audit.application.ports import AuditQueryFilter

router = APIRouter(prefix="/audit", tags=["audit"])


class AuditEntryResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    action: Literal[
        "WORKSPACE_ELEVATED_ACCESS",
        "ACCOUNT_CREATED",
        "ACCOUNT_ACTIVATED",
        "ACCOUNT_DEACTIVATED",
        "CREDENTIAL_RESET",
        "PASSWORD_CHANGED",
        "SESSION_REUSE_DETECTED",
        "TASK_REASSIGNED",
    ]
    actorUserId: str = Field(json_schema_extra={"format": "uuid"})
    actorDisplayName: str
    subjectUserId: str | None = Field(json_schema_extra={"format": "uuid"})
    subjectDisplayName: str | None
    justification: str | None = Field(
        description="Reason given for elevated access. Blank is allowed, and worth asking about."
    )
    correlationId: str | None = Field(
        description="Matches the `x-request-id` header, so an entry ties back to its log lines."
    )
    occurredAt: str = Field(json_schema_extra={"format": "date-time"})


def _user_id(value: str) -> UserId:
    if not is_uuid(value):
        raise ValidationError("Expected a UUID", "request.invalid_user_id")
    return UserId(value)


def _timestamp(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        raise ValidationError("before must be an ISO timestamp", "request.invalid_cursor") from None
    # A bare date or local time is read as UTC, as JavaScript's Date did.
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


def _limit(value: str | None) -> int:
    if value is None:
        return 50
    if not value.isdigit() or int(value) < 1:
        raise ValidationError("limit must be a positive integer", "request.invalid_limit")
    return min(int(value), 200)


@router.get(
    "",
    operation_id="Audit_list",
    summary="List audit entries, newest first",
    description=(
        "Every HR elevated-access grant appears here, along with account lifecycle events and detected "
        "refresh-token reuse. Entries never contain workspace content — only the fact that access "
        "happened, who by, and about whom."
    ),
)
@route_policy(capability="audit_log:read")
async def list_entries(
    request: Request,
    subjectUserId: Annotated[str | None, Query(json_schema_extra={"format": "uuid"})] = None,
    actorUserId: Annotated[str | None, Query(json_schema_extra={"format": "uuid"})] = None,
    before: Annotated[str | None, Query(description="ISO timestamp cursor.")] = None,
    limit: Annotated[str | None, Query(json_schema_extra={"default": 50, "maximum": 200})] = None,
) -> list[AuditEntryResponse]:
    entries = await container_of(request).audit.query.list(
        AuditQueryFilter(
            limit=_limit(limit),
            subject_user_id=_user_id(subjectUserId) if subjectUserId is not None else None,
            actor_user_id=_user_id(actorUserId) if actorUserId is not None else None,
            before=_timestamp(before) if before is not None else None,
        )
    )
    return [
        AuditEntryResponse(
            id=entry.id,
            action=entry.action,
            actorUserId=entry.actor_user_id,
            actorDisplayName=entry.actor_display_name,
            subjectUserId=entry.subject_user_id,
            subjectDisplayName=entry.subject_display_name,
            justification=entry.justification,
            correlationId=entry.correlation_id,
            occurredAt=iso(entry.occurred_at),
        )
        for entry in entries
    ]
