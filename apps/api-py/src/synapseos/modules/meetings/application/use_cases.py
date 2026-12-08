"""Meeting use cases. The HTTP ones take the request's authorized scope; the
stage processor takes the owner from the job."""

from __future__ import annotations

import builtins
from datetime import datetime
from typing import Any, Final, Literal

import structlog

from synapseos.kernel import (
    ActionItemId,
    AudioStorage,
    Clock,
    ConflictError,
    MeetingId,
    NotFoundError,
    PresignedUrl,
    UserId,
    ValidationError,
    WorkspaceScope,
    new_id,
)
from synapseos.modules.meetings.application.ports import (
    ActionItemRepository,
    MeetingPage,
    MeetingQuery,
    MeetingRepository,
    MeetingSummariser,
    MeetingSummary,
    SummarisationFailed,
    Transcriber,
    TranscriptionFailed,
    TranscriptionResult,
)
from synapseos.modules.meetings.domain import (
    ActionItem,
    Meeting,
    SupportedAudioMimeType,
    TranscriptLine,
    normalise_proposed_items,
    normalise_segments,
    validate_audio_size,
    validate_correction,
)
from synapseos.modules.tasks import TaskPriority, TaskUseCases

logger = structlog.get_logger("meetings")

# A long recording on a slow connection needs longer than a document does.
AUDIO_UPLOAD_EXPIRY_SECONDS: Final = 60 * 60
NO_SPEECH_SUMMARY: Final = "No speech was detected in this recording."

StageOutcome = Literal["done", "skipped", "failed"]
_UNSET: Any = object()


def _meeting_not_found() -> NotFoundError:
    return NotFoundError("Meeting", "meetings.not_found")


def _item_not_found() -> NotFoundError:
    return NotFoundError("Action item", "meetings.action_item_not_found")


class MeetingUseCases:
    def __init__(self, meetings: MeetingRepository, storage: AudioStorage, clock: Clock) -> None:
        self._meetings = meetings
        self._storage = storage
        self._clock = clock

    async def request_upload(
        self,
        scope: WorkspaceScope,
        *,
        filename: str,
        mime_type: SupportedAudioMimeType,
        size_bytes: int,
        title: str | None = None,
        recorded_at: datetime | None = None,
        language_hint: str | None = None,
    ) -> tuple[Meeting, PresignedUrl]:
        validate_audio_size(size_bytes)
        meeting_id = MeetingId(new_id())
        storage_key = f"meetings/{scope.subject_user_id}/{meeting_id}"
        meeting = Meeting.register(
            id=meeting_id,
            owner_id=scope.subject_user_id,
            title=title,
            recorded_at=recorded_at,
            filename=filename,
            mime_type=mime_type,
            size_bytes=size_bytes,
            storage_key=storage_key,
            language_hint=language_hint,
            now=self._clock.now(),
        )
        presigned = await self._storage.presign_upload(
            key=storage_key,
            content_type=mime_type,
            content_length=size_bytes,
            expires_in_seconds=AUDIO_UPLOAD_EXPIRY_SECONDS,
        )
        await self._meetings.save(scope, meeting)
        return meeting, presigned

    async def confirm_upload(self, scope: WorkspaceScope, id: MeetingId) -> Meeting:
        meeting = await self.get(scope, id)
        head = await self._storage.head(meeting.storage_key)
        if not head.exists:
            raise ConflictError(
                "No recording has been uploaded for this meeting yet", "meetings.upload_missing"
            )
        if head.size_bytes != meeting.size_bytes:
            raise ValidationError(
                f"Uploaded file is {head.size_bytes} bytes; {meeting.size_bytes} were declared",
                "meetings.size_mismatch",
            )
        meeting.confirm_uploaded(self._clock.now())
        await self._meetings.save(scope, meeting)
        return meeting

    async def list(self, scope: WorkspaceScope, query: MeetingQuery) -> MeetingPage:
        return await self._meetings.search(scope, query)

    async def get(self, scope: WorkspaceScope, id: MeetingId) -> Meeting:
        meeting = await self._meetings.find_by_id(scope, id)
        if meeting is None:
            raise _meeting_not_found()
        return meeting

    async def transcript(
        self, scope: WorkspaceScope, id: MeetingId
    ) -> tuple[Meeting, builtins.list[TranscriptLine]]:
        meeting = await self.get(scope, id)
        if not meeting.has_transcript:
            raise ConflictError(
                f"This meeting has no transcript yet (status: {meeting.status})",
                "meetings.transcript_not_ready",
            )
        return meeting, await self._meetings.find_transcript(scope, id)

    async def audio_url(self, scope: WorkspaceScope, id: MeetingId) -> PresignedUrl:
        meeting = await self.get(scope, id)
        return await self._storage.presign_download(key=meeting.storage_key, filename=meeting.filename)

    async def update(
        self,
        scope: WorkspaceScope,
        id: MeetingId,
        *,
        title: str = _UNSET,
        recorded_at: datetime | None = _UNSET,
    ) -> Meeting:
        meeting = await self.get(scope, id)
        # Only what was given: the domain has its own notion of "not given".
        changes: dict[str, Any] = {}
        if title is not _UNSET:
            changes["title"] = title
        if recorded_at is not _UNSET:
            changes["recorded_at"] = recorded_at
        meeting.update(self._clock.now(), **changes)
        await self._meetings.save(scope, meeting)
        return meeting

    async def delete(self, scope: WorkspaceScope, id: MeetingId) -> None:
        meeting = await self.get(scope, id)
        await self._meetings.delete(scope, id)
        # After the row, never fatal — an orphaned recording beats a row
        # pointing at nothing.
        try:
            await self._storage.delete(meeting.storage_key)
        except Exception:
            logger.exception("meeting_recording_delete_failed", storage_key=meeting.storage_key)

    async def retry(self, scope: WorkspaceScope, id: MeetingId) -> Meeting:
        meeting = await self.get(scope, id)
        meeting.retry(self._clock.now())
        await self._meetings.save(scope, meeting)
        return meeting

    async def correct_line(
        self, scope: WorkspaceScope, id: MeetingId, position: int, text: str | None
    ) -> TranscriptLine:
        """`text` None reverts the line to what transcription produced."""
        corrected = None if text is None else validate_correction(text)
        meeting = await self.get(scope, id)
        meeting.correct_transcript(self._clock.now())
        line = await self._meetings.save_transcript_correction(scope, meeting, position, corrected)
        if line is None:
            raise NotFoundError("Transcript line", "meetings.transcript_line_not_found")
        return line

    async def regenerate_summary(self, scope: WorkspaceScope, id: MeetingId) -> Meeting:
        meeting = await self.get(scope, id)
        meeting.regenerate_summary(self._clock.now())
        await self._meetings.save(scope, meeting)
        return meeting


def task_title_from(description: str) -> str:
    return description if len(description) <= 200 else f"{description[:197].rstrip()}..."


def task_description_from(item: ActionItem, meeting: Meeting) -> str:
    lines = [f'From the meeting "{meeting.title}".']
    if len(item.description) > 200:
        lines += ["", item.description]
    if item.assignee_name is not None:
        lines.append(f"Mentioned for: {item.assignee_name}")
    if item.due_hint is not None:
        lines.append(f"Due (as said): {item.due_hint}")
    return "\n".join(lines)


class ActionItemUseCases:
    def __init__(
        self, meetings: MeetingRepository, items: ActionItemRepository, tasks: TaskUseCases, clock: Clock
    ) -> None:
        self._meetings = meetings
        self._items = items
        self._tasks = tasks
        self._clock = clock

    async def list(self, scope: WorkspaceScope, meeting_id: MeetingId) -> list[ActionItem]:
        items = await self._items.list_for_meeting(scope, meeting_id)
        if items is None:
            raise _meeting_not_found()
        return items

    async def accept(
        self,
        scope: WorkspaceScope,
        meeting_id: MeetingId,
        item_id: ActionItemId,
        *,
        title: str | None = None,
        description: str | None = _UNSET,
        priority: TaskPriority | None = None,
        due_at: datetime | None = None,
    ) -> ActionItem:
        """The task lands in the SCOPE's workspace — the meeting owner's —
        whatever name the item mentions. Safe to repeat: task creation is
        idempotent per action item."""
        meeting = await self._meetings.find_by_id(scope, meeting_id)
        if meeting is None:
            raise _meeting_not_found()
        item = await self._items.find_by_id(scope, meeting_id, item_id)
        if item is None:
            raise _item_not_found()
        item.ensure_acceptable()
        task = await self._tasks.create(
            scope,
            title=title if title is not None else task_title_from(item.description),
            description=task_description_from(item, meeting) if description is _UNSET else description,
            priority=priority or "MEDIUM",
            due_at=due_at,
            created_from_action_item_id=item.id,
        )
        item.accept(task.id, self._clock.now())
        await self._items.save(scope, item)
        return item

    async def discard(
        self, scope: WorkspaceScope, meeting_id: MeetingId, item_id: ActionItemId
    ) -> ActionItem:
        item = await self._items.find_by_id(scope, meeting_id, item_id)
        if item is None:
            raise _item_not_found()
        item.discard(self._clock.now())
        await self._items.save(scope, item)
        return item


class ProcessMeetingStage:
    """The worker's half; idempotent per stage, because delivery is at least once."""

    def __init__(
        self,
        meetings: MeetingRepository,
        transcriber: Transcriber,
        summariser: MeetingSummariser,
        clock: Clock,
    ) -> None:
        self._meetings = meetings
        self._transcriber = transcriber
        self._summariser = summariser
        self._clock = clock

    async def __call__(
        self,
        *,
        meeting_id: MeetingId,
        owner_id: UserId,
        stage: Literal["TRANSCRIBE", "SUMMARISE"],
        final_attempt: bool,
    ) -> StageOutcome:
        meeting = await self._meetings.find_for_worker(meeting_id, owner_id)
        if meeting is None:
            logger.warning("meeting_job_for_missing_meeting", meeting_id=meeting_id)
            return "skipped"
        if stage == "TRANSCRIBE":
            return (
                await self._transcribe(meeting, final_attempt)
                if meeting.status == "TRANSCRIBING"
                else "skipped"
            )
        return await self._summarise(meeting, final_attempt) if meeting.status == "SUMMARISING" else "skipped"

    async def _transcribe(self, meeting: Meeting, final_attempt: bool) -> StageOutcome:
        if not self._transcriber.is_available:
            meeting.fail_transcription(
                "Transcription is not configured on this deployment", self._clock.now()
            )
            await self._meetings.save_from_worker(meeting)
            return "failed"
        result: TranscriptionResult
        try:
            result = await self._transcriber.transcribe(
                storage_key=meeting.storage_key,
                mime_type=meeting.mime_type,
                language_hint=meeting.language_hint,
            )
        except Exception as error:
            known = error if isinstance(error, TranscriptionFailed) else None
            if (known is None or known.retryable) and not final_attempt:
                raise
            meeting.fail_transcription(
                known.message if known else "Transcription failed after several attempts. Try again later.",
                self._clock.now(),
            )
            await self._meetings.save_from_worker(meeting)
            if known is None:
                logger.error("meeting_transcription_failed", meeting_id=meeting.id, exc_info=error)
            return "failed"
        segments = normalise_segments(result.segments)
        meeting.complete_transcription(
            detected_language=result.detected_language,
            duration_ms=result.duration_ms,
            segment_count=len(segments),
            now=self._clock.now(),
        )
        await self._meetings.save_from_worker(meeting, transcript=segments)
        return "done"

    async def _summarise(self, meeting: Meeting, final_attempt: bool) -> StageOutcome:
        if not self._summariser.is_available:
            meeting.fail_summary("Summarisation is not configured on this deployment", self._clock.now())
            await self._meetings.save_from_worker(meeting)
            return "failed"
        segments = await self._meetings.find_transcript_for_worker(meeting.id, meeting.owner_id)
        if not segments:
            # Silence is a result, not a failure: no model call, nothing to retry.
            meeting.complete_summary(summary=NO_SPEECH_SUMMARY, key_points=[], now=self._clock.now())
            await self._meetings.save_from_worker(meeting, action_items=[])
            return "done"
        result: MeetingSummary
        try:
            result = await self._summariser.summarise(
                title=meeting.title, recorded_at=meeting.recorded_at, segments=segments
            )
        except Exception as error:
            known = error if isinstance(error, SummarisationFailed) else None
            if (known is None or known.retryable) and not final_attempt:
                raise
            meeting.fail_summary(
                known.message if known else "Summarisation failed after several attempts. Try again later.",
                self._clock.now(),
            )
            await self._meetings.save_from_worker(meeting)
            if known is None:
                logger.error("meeting_summarisation_failed", meeting_id=meeting.id, exc_info=error)
            return "failed"
        meeting.complete_summary(summary=result.summary, key_points=result.key_points, now=self._clock.now())
        await self._meetings.save_from_worker(
            meeting, action_items=normalise_proposed_items(result.action_items, meeting.duration_ms)
        )
        return "done"
