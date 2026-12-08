"""`/meetings` — upload a recording, get a timestamped transcript, a summary,
and action items to accept into tasks.

Upload is the same two-step flow as documents — reserve, PUT straight to
storage, confirm — and every route is workspace-scoped, so HR elevated access
works and is audited exactly as it is for tasks and documents.
"""

from __future__ import annotations

import math
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request, Response, status
from pydantic import Field, StringConstraints

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import IsoTimestamp, RequestBody, ResponseBody, parse_timestamp
from synapseos.kernel import ActionItemId, MeetingId, ValidationError, is_uuid, iso
from synapseos.modules.meetings.application.ports import MeetingQuery
from synapseos.modules.meetings.application.use_cases import ActionItemUseCases, MeetingUseCases
from synapseos.modules.meetings.domain import (
    MAX_AUDIO_BYTES,
    MAX_CORRECTION_LENGTH,
    MAX_TITLE_LENGTH,
    ActionItem,
    ActionItemStatus,
    Meeting,
    MeetingStatus,
    SupportedAudioMimeType,
    TranscriptLine,
)
from synapseos.modules.tasks import TaskPriority

router = APIRouter(prefix="/meetings", tags=["meetings"])

Title = Annotated[str, StringConstraints(min_length=1, max_length=MAX_TITLE_LENGTH)]
MAX_POSITION = 1_000_000


# ── Request bodies ────────────────────────────────────────────────────────


class RequestMeetingUploadDto(RequestBody):
    filename: Annotated[str, StringConstraints(min_length=1, max_length=400)] = Field(
        examples=["weekly-sync.m4a"]
    )
    mimeType: SupportedAudioMimeType = Field(
        description=(
            "Declared type; shapes the upload URL only. Video files are accepted and only their audio is "
            "used. A file that turns out not to contain readable audio fails transcription."
        )
    )
    sizeBytes: int = Field(ge=1, le=MAX_AUDIO_BYTES, strict=True)
    title: Title | None = Field(default=None, description="Defaults to the filename without its extension.")
    recordedAt: IsoTimestamp | None = Field(default=None, description="When the meeting took place.")
    language: Annotated[str, StringConstraints(pattern=r"^[a-z]{2,3}$")] | None = Field(
        default=None,
        description="ISO-639-1 language code. Improves accuracy and speed; omit to let the model detect it.",
    )


class UpdateMeetingDto(RequestBody):
    title: Title | None = None
    recordedAt: IsoTimestamp | None = None


class CorrectTranscriptLineDto(RequestBody):
    text: Annotated[str, StringConstraints(min_length=1, max_length=MAX_CORRECTION_LENGTH)]


class AcceptActionItemDto(RequestBody):
    title: Annotated[str, StringConstraints(min_length=1, max_length=200)] | None = Field(
        default=None, description="Task title. Defaults to the action item text."
    )
    description: Annotated[str, StringConstraints(max_length=10_000)] | None = Field(
        default=None, description="Task description. Defaults to where the item came from; null for none."
    )
    priority: TaskPriority | None = None
    dueAt: IsoTimestamp | None = None


# ── Responses ─────────────────────────────────────────────────────────────


class MeetingUploadTicketResponse(ResponseBody):
    meetingId: str = Field(json_schema_extra={"format": "uuid"})
    uploadUrl: str = Field(
        description=(
            "PUT the recording here directly, with the same Content-Type and Content-Length. No "
            "Authorization header — the signature is the authorization. Valid for one hour."
        )
    )
    expiresAt: str = Field(json_schema_extra={"format": "date-time"})


class MeetingResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    ownerId: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    recordedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    filename: str
    mimeType: str
    sizeBytes: int
    status: MeetingStatus = Field(
        description=(
            "AWAITING_UPLOAD until the recording arrives, then TRANSCRIBING → SUMMARISING → READY. Poll "
            "while `isProcessing` is true; a long recording takes minutes. The transcript is readable from "
            "SUMMARISING onward, and stays readable if only the summary fails (FAILED_SUMMARY)."
        )
    )
    isProcessing: bool
    failureReason: str | None
    languageHint: str | None
    detectedLanguage: str | None
    durationMs: int | None
    segmentCount: int | None
    hasTranscript: bool
    summary: str | None
    keyPoints: list[str] | None
    uploadedAt: str = Field(json_schema_extra={"format": "date-time"})
    transcribedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    summarisedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    transcriptEditedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    summaryOutdated: bool = Field(
        description=(
            "True when the transcript was corrected after the summary was written. Offer "
            "POST /meetings/{id}/regenerate-summary."
        )
    )


class MeetingPageResponse(ResponseBody):
    items: list[MeetingResponse]
    total: int
    limit: int
    offset: int


class TranscriptSegmentResponse(ResponseBody):
    position: int
    startMs: int
    endMs: int
    speaker: str | None
    text: str
    edited: bool
    originalText: str | None
    editedAt: str | None = Field(json_schema_extra={"format": "date-time"})


class TranscriptResponse(ResponseBody):
    meetingId: str = Field(json_schema_extra={"format": "uuid"})
    detectedLanguage: str | None
    durationMs: int | None
    segments: list[TranscriptSegmentResponse]


class AudioUrlResponse(ResponseBody):
    url: str = Field(description="Short-lived. Treat as a credential; do not log it.")
    expiresAt: str = Field(json_schema_extra={"format": "date-time"})


class ActionItemResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    meetingId: str = Field(json_schema_extra={"format": "uuid"})
    position: int
    description: str
    assigneeName: str | None = Field(
        description=(
            "The name the transcript attached to the work. Shown for context only: accepting the item "
            "always creates the task in the meeting owner's own workspace."
        )
    )
    dueHint: str | None
    sourceStartMs: int | None
    status: ActionItemStatus = Field(
        description=(
            "PROPOSED awaits a decision. ACCEPTED stays ACCEPTED even if the task is later deleted (taskId "
            "then becomes null). A DISCARDED item can still be accepted."
        )
    )
    taskId: str | None
    resolvedAt: str | None = Field(json_schema_extra={"format": "date-time"})


class ActionItemListResponse(ResponseBody):
    items: list[ActionItemResponse]


def _iso_or_none(value: Any) -> str | None:
    return None if value is None else iso(value)


def meeting_response(meeting: Meeting) -> MeetingResponse:
    return MeetingResponse(
        id=meeting.id,
        ownerId=meeting.owner_id,
        title=meeting.title,
        recordedAt=_iso_or_none(meeting.recorded_at),
        filename=meeting.filename,
        mimeType=meeting.mime_type,
        sizeBytes=meeting.size_bytes,
        status=meeting.status,
        isProcessing=meeting.is_processing,
        failureReason=meeting.failure_reason,
        languageHint=meeting.language_hint,
        detectedLanguage=meeting.detected_language,
        durationMs=meeting.duration_ms,
        segmentCount=meeting.segment_count,
        hasTranscript=meeting.has_transcript,
        summary=meeting.summary,
        keyPoints=meeting.key_points,
        uploadedAt=iso(meeting.uploaded_at),
        transcribedAt=_iso_or_none(meeting.transcribed_at),
        summarisedAt=_iso_or_none(meeting.summarised_at),
        transcriptEditedAt=_iso_or_none(meeting.transcript_edited_at),
        summaryOutdated=meeting.summary_outdated,
    )


def line_response(line: TranscriptLine) -> TranscriptSegmentResponse:
    return TranscriptSegmentResponse(
        position=line.position,
        startMs=line.start_ms,
        endMs=line.end_ms,
        speaker=line.speaker,
        text=line.text,
        edited=line.edited_at is not None,
        originalText=line.original_text,
        editedAt=_iso_or_none(line.edited_at),
    )


def action_item_response(item: ActionItem) -> ActionItemResponse:
    return ActionItemResponse(
        id=item.id,
        meetingId=item.meeting_id,
        position=item.position,
        description=item.description,
        assigneeName=item.assignee_name,
        dueHint=item.due_hint,
        sourceStartMs=item.source_start_ms,
        status=item.status,
        taskId=item.task_id,
        resolvedAt=_iso_or_none(item.resolved_at),
    )


# ── Path parameters ───────────────────────────────────────────────────────


def _meeting_id(value: str) -> MeetingId:
    if not is_uuid(value):
        raise ValidationError("meetingId must be a UUID", "request.invalid_meeting_id")
    return MeetingId(value)


def _item_id(value: str) -> ActionItemId:
    if not is_uuid(value):
        raise ValidationError("itemId must be a UUID", "request.invalid_action_item_id")
    return ActionItemId(value)


def _position(value: str) -> int:
    try:
        number = float(value)
    except ValueError:
        number = math.nan
    if not number.is_integer() or not 0 <= number <= MAX_POSITION:
        raise ValidationError("position must be a line number from 0", "request.invalid_position")
    return int(number)


def _meetings(request: Request) -> MeetingUseCases:
    return container_of(request).meetings.use_cases


def _action_items(request: Request) -> ActionItemUseCases:
    return container_of(request).meetings.action_items


# ── Routes ────────────────────────────────────────────────────────────────


@router.post(
    "/upload-url",
    operation_id="Meetings_upload",
    summary="Step 1 — reserve a meeting and get an upload URL for the recording",
    description=(
        "Creates the meeting in AWAITING_UPLOAD and returns a presigned PUT URL valid for one hour. "
        "Content-Type and Content-Length are signed in."
    ),
    status_code=status.HTTP_201_CREATED,
    responses={400: {"description": "Unsupported type, or the file exceeds the size limit."}},
)
@route_policy(workspace_scope=True)
async def upload(
    request: Request, scope: CurrentScope, body: RequestMeetingUploadDto
) -> MeetingUploadTicketResponse:
    meeting, presigned = await _meetings(request).request_upload(
        scope,
        filename=body.filename,
        mime_type=body.mimeType,
        size_bytes=body.sizeBytes,
        title=body.title,
        recorded_at=parse_timestamp(body.recordedAt) if body.recordedAt is not None else None,
        language_hint=body.language,
    )
    return MeetingUploadTicketResponse(
        meetingId=meeting.id, uploadUrl=presigned.url, expiresAt=iso(presigned.expires_at)
    )


@router.post(
    "/{meetingId}/confirm",
    operation_id="Meetings_confirm",
    summary="Step 2 — confirm the upload and start transcription",
    description="Verifies the recording landed, then queues it. Poll until `isProcessing` is false.",
    responses={409: {"description": "No recording was uploaded, or it was already confirmed."}},
)
@route_policy(workspace_scope=True)
async def confirm(request: Request, scope: CurrentScope, meetingId: str) -> MeetingResponse:
    return meeting_response(await _meetings(request).confirm_upload(scope, _meeting_id(meetingId)))


@router.get("", operation_id="Meetings_list", summary="List meetings, most recent first")
@route_policy(workspace_scope=True)
async def list_meetings(
    request: Request,
    scope: CurrentScope,
    status_: Annotated[list[MeetingStatus] | None, Query(alias="status")] = None,
    search: Annotated[str | None, Query(max_length=200, description="Keyword match on the title.")] = None,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> MeetingPageResponse:
    page = await _meetings(request).list(
        scope, MeetingQuery(limit=limit, offset=offset, status=status_, search=search)
    )
    return MeetingPageResponse(
        items=[meeting_response(m) for m in page.items], total=page.total, limit=limit, offset=offset
    )


@router.get(
    "/{meetingId}",
    operation_id="Meetings_get",
    summary="Fetch one meeting",
    responses={404: {"description": "No such meeting in this workspace."}},
)
@route_policy(workspace_scope=True)
async def get(request: Request, scope: CurrentScope, meetingId: str) -> MeetingResponse:
    return meeting_response(await _meetings(request).get(scope, _meeting_id(meetingId)))


@router.get(
    "/{meetingId}/transcript",
    operation_id="Meetings_transcript",
    summary="The timestamped transcript",
    description="Segments in order. Use `startMs` to seek the audio from /audio-url.",
    responses={409: {"description": "Transcription has not finished."}},
)
@route_policy(workspace_scope=True)
async def transcript(request: Request, scope: CurrentScope, meetingId: str) -> TranscriptResponse:
    meeting, lines = await _meetings(request).transcript(scope, _meeting_id(meetingId))
    return TranscriptResponse(
        meetingId=meeting.id,
        detectedLanguage=meeting.detected_language,
        durationMs=meeting.duration_ms,
        segments=[line_response(line) for line in lines],
    )


@router.get(
    "/{meetingId}/audio-url",
    operation_id="Meetings_audioUrl",
    summary="Get a short-lived URL for playing the recording",
)
@route_policy(workspace_scope=True)
async def audio_url(request: Request, scope: CurrentScope, meetingId: str) -> AudioUrlResponse:
    link = await _meetings(request).audio_url(scope, _meeting_id(meetingId))
    return AudioUrlResponse(url=link.url, expiresAt=iso(link.expires_at))


@router.patch(
    "/{meetingId}",
    operation_id="Meetings_update",
    summary="Rename a meeting or set when it took place",
)
@route_policy(workspace_scope=True)
async def update(
    request: Request, scope: CurrentScope, meetingId: str, body: UpdateMeetingDto
) -> MeetingResponse:
    id = _meeting_id(meetingId)
    changes: dict[str, Any] = {}
    if body.title is not None:
        changes["title"] = body.title
    if "recordedAt" in body.model_fields_set:
        changes["recorded_at"] = parse_timestamp(body.recordedAt) if body.recordedAt is not None else None
    return meeting_response(await _meetings(request).update(scope, id, **changes))


@router.patch(
    "/{meetingId}/transcript/segments/{position}",
    operation_id="Meetings_correctLine",
    summary="Correct one line of the transcript",
    description=(
        "Fix a misheard word or name. The original is kept for revert, and search is updated with the "
        "corrected text. The summary is not rewritten automatically — the meeting then reports "
        "`summaryOutdated: true`. Refused (409) while the meeting is being processed."
    ),
    responses={409: {"description": "The meeting is being processed, or has no transcript yet."}},
)
@route_policy(workspace_scope=True)
async def correct_line(
    request: Request, scope: CurrentScope, meetingId: str, position: str, body: CorrectTranscriptLineDto
) -> TranscriptSegmentResponse:
    line = await _meetings(request).correct_line(
        scope, _meeting_id(meetingId), _position(position), body.text
    )
    return line_response(line)


@router.post(
    "/{meetingId}/transcript/segments/{position}/revert",
    operation_id="Meetings_revertLine",
    summary="Restore a corrected line to what transcription produced",
)
@route_policy(workspace_scope=True)
async def revert_line(
    request: Request, scope: CurrentScope, meetingId: str, position: str
) -> TranscriptSegmentResponse:
    line = await _meetings(request).correct_line(scope, _meeting_id(meetingId), _position(position), None)
    return line_response(line)


@router.post(
    "/{meetingId}/regenerate-summary",
    operation_id="Meetings_regenerateSummary",
    summary="Write the summary again from the current transcript",
    description=(
        "Re-runs only the summary stage (the recording is not re-transcribed). Action items already "
        "accepted or discarded are kept with their tasks; only undecided ones are replaced."
    ),
    responses={409: {"description": "The meeting is still being processed."}},
)
@route_policy(workspace_scope=True, rate_limit="model")
async def regenerate_summary(request: Request, scope: CurrentScope, meetingId: str) -> MeetingResponse:
    return meeting_response(await _meetings(request).regenerate_summary(scope, _meeting_id(meetingId)))


@router.post(
    "/{meetingId}/retry",
    operation_id="Meetings_retry",
    summary="Re-run the failed stage",
    description=(
        "From FAILED_TRANSCRIPTION re-runs transcription; from FAILED_SUMMARY re-runs only the summary, "
        "keeping the transcript."
    ),
    responses={409: {"description": "The meeting has not failed."}},
)
@route_policy(workspace_scope=True)
async def retry(request: Request, scope: CurrentScope, meetingId: str) -> MeetingResponse:
    return meeting_response(await _meetings(request).retry(scope, _meeting_id(meetingId)))


@router.get(
    "/{meetingId}/action-items",
    operation_id="Meetings_actionItems",
    summary="List the action items found in a meeting",
    description="Empty until the summary stage completes.",
)
@route_policy(workspace_scope=True)
async def action_items(request: Request, scope: CurrentScope, meetingId: str) -> ActionItemListResponse:
    items = await _action_items(request).list(scope, _meeting_id(meetingId))
    return ActionItemListResponse(items=[action_item_response(item) for item in items])


@router.post(
    "/{meetingId}/action-items/{itemId}/accept",
    operation_id="Meetings_accept",
    summary="Accept an action item, creating a task from it",
    description=(
        "Optionally edit the task first: every body field is optional, and an empty body accepts the item "
        "as proposed. The task is always created in the meeting owner's workspace, whatever name the item "
        "mentions. Safe to repeat after a network error: a second accept never creates a second task."
    ),
    responses={409: {"description": "The item was already accepted."}},
)
@route_policy(workspace_scope=True)
async def accept(
    request: Request, scope: CurrentScope, meetingId: str, itemId: str, body: AcceptActionItemDto
) -> ActionItemResponse:
    meeting_id, item_id = _meeting_id(meetingId), _item_id(itemId)
    changes: dict[str, Any] = {}
    if "description" in body.model_fields_set:
        changes["description"] = body.description
    item = await _action_items(request).accept(
        scope,
        meeting_id,
        item_id,
        title=body.title,
        priority=body.priority,
        due_at=parse_timestamp(body.dueAt) if body.dueAt is not None else None,
        **changes,
    )
    return action_item_response(item)


@router.post(
    "/{meetingId}/action-items/{itemId}/discard",
    operation_id="Meetings_discard",
    summary="Discard an action item. It can still be accepted later.",
    responses={409: {"description": "The item was already accepted."}},
)
@route_policy(workspace_scope=True)
async def discard(request: Request, scope: CurrentScope, meetingId: str, itemId: str) -> ActionItemResponse:
    meeting_id, item_id = _meeting_id(meetingId), _item_id(itemId)
    return action_item_response(await _action_items(request).discard(scope, meeting_id, item_id))


@router.delete(
    "/{meetingId}",
    operation_id="Meetings_remove",
    summary="Delete a meeting, its transcript, and the recording",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
@route_policy(workspace_scope=True)
async def remove(request: Request, scope: CurrentScope, meetingId: str) -> Response:
    await _meetings(request).delete(scope, _meeting_id(meetingId))
    return Response(status_code=status.HTTP_204_NO_CONTENT)
