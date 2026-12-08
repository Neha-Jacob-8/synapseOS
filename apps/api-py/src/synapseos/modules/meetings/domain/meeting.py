"""The meeting aggregate.

Mirrors `Document`: the status is the pipeline STAGE, each stage persists its
output before the next begins (§3.2), and AWAITING_UPLOAD covers the window
before the presigned upload lands.

The owner is the UPLOADER, which is load-bearing: action items become tasks
owned by this user and nobody else, whatever names the transcript mentions.
The transcript itself is not held here — it can run to thousands of segments
and almost nothing that loads a meeting needs them.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import Any, ClassVar, Final, Literal, get_args

from synapseos.kernel import AggregateRoot, ConflictError, DomainEvent, MeetingId, UserId, ValidationError
from synapseos.modules.meetings.domain.transcript import validate_audio_size

MeetingStatus = Literal[
    "AWAITING_UPLOAD", "TRANSCRIBING", "SUMMARISING", "READY", "FAILED_TRANSCRIPTION", "FAILED_SUMMARY"
]
MEETING_STATUSES: Final[tuple[MeetingStatus, ...]] = get_args(MeetingStatus)
RetryStage = Literal["TRANSCRIBE", "SUMMARISE"]

MAX_TITLE_LENGTH: Final = 200
MAX_FAILURE_REASON: Final = 2_000
_EXTENSION: Final = re.compile(r"\.[^.]+$")
_UNSET: Any = object()


@dataclass(frozen=True, kw_only=True)
class MeetingTranscriptionRequested(DomainEvent):
    """On confirm AND retry: each emission is its own job."""

    event_name: ClassVar[str] = "meetings.transcription_requested"
    meeting_id: MeetingId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class MeetingSummaryRequested(DomainEvent):
    """Queued in the same transaction that stored the transcript."""

    event_name: ClassVar[str] = "meetings.summary_requested"
    meeting_id: MeetingId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class MeetingFailed(DomainEvent):
    event_name: ClassVar[str] = "meetings.failed"
    meeting_id: MeetingId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class MeetingIndexable(DomainEvent):
    event_name: ClassVar[str] = "meetings.indexable"
    meeting_id: MeetingId
    owner_id: UserId


def validate_title(raw: str) -> str:
    title = raw.strip()
    if not title:
        raise ValidationError("Title is required", "meetings.title_required")
    if len(title) > MAX_TITLE_LENGTH:
        raise ValidationError(
            f"Title must be at most {MAX_TITLE_LENGTH} characters", "meetings.title_too_long"
        )
    return title


def title_from_filename(filename: str) -> str:
    stem = _EXTENSION.sub("", filename, count=1).strip()
    return (stem or filename)[:MAX_TITLE_LENGTH]


class Meeting(AggregateRoot):
    def __init__(
        self,
        *,
        id: MeetingId,
        owner_id: UserId,
        title: str,
        recorded_at: datetime | None,
        filename: str,
        mime_type: str,
        size_bytes: int,
        storage_key: str,
        language_hint: str | None,
        status: MeetingStatus,
        failure_reason: str | None,
        detected_language: str | None,
        duration_ms: int | None,
        segment_count: int | None,
        summary: str | None,
        key_points: list[str] | None,
        uploaded_at: datetime,
        transcribed_at: datetime | None,
        summarised_at: datetime | None,
        transcript_edited_at: datetime | None,
    ) -> None:
        super().__init__()
        self.id = id
        self.owner_id = owner_id
        self._title = title
        self._recorded_at = recorded_at
        self.filename = filename
        self.mime_type = mime_type
        self.size_bytes = size_bytes
        self.storage_key = storage_key
        self.language_hint = language_hint
        self._status: MeetingStatus = status
        self._failure_reason = failure_reason
        self._detected_language = detected_language
        self._duration_ms = duration_ms
        self._segment_count = segment_count
        self._summary = summary
        self._key_points = key_points
        self.uploaded_at = uploaded_at
        self._transcribed_at = transcribed_at
        self._summarised_at = summarised_at
        self._transcript_edited_at = transcript_edited_at

    # ── Read access ───────────────────────────────────────────────────────
    @property
    def title(self) -> str:
        return self._title

    @property
    def recorded_at(self) -> datetime | None:
        return self._recorded_at

    @property
    def status(self) -> MeetingStatus:
        return self._status

    @property
    def failure_reason(self) -> str | None:
        return self._failure_reason

    @property
    def detected_language(self) -> str | None:
        return self._detected_language

    @property
    def duration_ms(self) -> int | None:
        return self._duration_ms

    @property
    def segment_count(self) -> int | None:
        return self._segment_count

    @property
    def summary(self) -> str | None:
        return self._summary

    @property
    def key_points(self) -> list[str] | None:
        return None if self._key_points is None else list(self._key_points)

    @property
    def transcribed_at(self) -> datetime | None:
        return self._transcribed_at

    @property
    def summarised_at(self) -> datetime | None:
        return self._summarised_at

    @property
    def transcript_edited_at(self) -> datetime | None:
        return self._transcript_edited_at

    @property
    def summary_outdated(self) -> bool:
        """The transcript was corrected after the summary was written."""
        return (
            self._transcript_edited_at is not None
            and self._summarised_at is not None
            and self._transcript_edited_at > self._summarised_at
            and self._status in ("READY", "FAILED_SUMMARY")
        )

    @property
    def is_processing(self) -> bool:
        return self._status in ("TRANSCRIBING", "SUMMARISING")

    @property
    def has_transcript(self) -> bool:
        """Readable from the moment it is stored; a pending or failed summary
        must not hide it."""
        return self._status in ("SUMMARISING", "READY", "FAILED_SUMMARY")

    def _event(self, kind: type[DomainEvent], now: datetime) -> None:
        self._record(kind(meeting_id=self.id, owner_id=self.owner_id, occurred_at=now))  # type: ignore[call-arg]

    # ── Behaviour ─────────────────────────────────────────────────────────
    @classmethod
    def register(
        cls,
        *,
        id: MeetingId,
        owner_id: UserId,
        filename: str,
        mime_type: str,
        size_bytes: int,
        storage_key: str,
        now: datetime,
        title: str | None = None,
        recorded_at: datetime | None = None,
        language_hint: str | None = None,
    ) -> Meeting:
        name = filename.strip()
        if not name:
            raise ValidationError("Filename is required", "meetings.filename_required")
        if len(name) > 400:
            raise ValidationError("Filename is too long", "meetings.filename_too_long")
        # No title: the filename without its extension beats nothing.
        resolved_title = validate_title(title if title is not None else title_from_filename(name))
        validate_audio_size(size_bytes)
        return cls(
            id=id,
            owner_id=owner_id,
            title=resolved_title,
            recorded_at=recorded_at,
            filename=name,
            mime_type=mime_type,
            size_bytes=size_bytes,
            storage_key=storage_key,
            language_hint=language_hint,
            status="AWAITING_UPLOAD",
            failure_reason=None,
            detected_language=None,
            duration_ms=None,
            segment_count=None,
            summary=None,
            key_points=None,
            uploaded_at=now,
            transcribed_at=None,
            summarised_at=None,
            transcript_edited_at=None,
        )

    def confirm_uploaded(self, now: datetime) -> None:
        if self._status != "AWAITING_UPLOAD":
            raise ConflictError(
                f"Upload was already confirmed (status: {self._status})", "meetings.already_uploaded"
            )
        self._status = "TRANSCRIBING"
        self._event(MeetingTranscriptionRequested, now)

    def complete_transcription(
        self, *, detected_language: str | None, duration_ms: float, segment_count: int, now: datetime
    ) -> None:
        self._detected_language = detected_language
        self._duration_ms = max(0, int(duration_ms + 0.5))
        self._segment_count = segment_count
        self._failure_reason = None
        self._status = "SUMMARISING"
        self._transcribed_at = now
        # Searchable now — nobody should wait on a summary to find what was said.
        self._event(MeetingIndexable, now)
        self._event(MeetingSummaryRequested, now)

    def complete_summary(self, *, summary: str, key_points: list[str], now: datetime) -> None:
        self._summary = summary
        self._key_points = list(key_points)
        self._failure_reason = None
        self._status = "READY"
        self._summarised_at = now
        self._event(MeetingIndexable, now)

    def fail_summary(self, reason: str, now: datetime) -> None:
        self._status = "FAILED_SUMMARY"
        self._failure_reason = reason[:MAX_FAILURE_REASON]
        self._event(MeetingFailed, now)

    def fail_transcription(self, reason: str, now: datetime) -> None:
        """Only once retrying has stopped helping: a meeting shown FAILED while
        the queue still retries invites a manual retry that races it."""
        self._status = "FAILED_TRANSCRIPTION"
        self._failure_reason = reason[:MAX_FAILURE_REASON]
        self._event(MeetingFailed, now)

    def retry(self, now: datetime) -> RetryStage:
        """Only the failed stage: a failed summary keeps its transcript, so an
        hour of audio is never re-transcribed for a cheap LLM call."""
        if self._status == "FAILED_TRANSCRIPTION":
            self._status, self._failure_reason = "TRANSCRIBING", None
            self._event(MeetingTranscriptionRequested, now)
            return "TRANSCRIBE"
        if self._status == "FAILED_SUMMARY":
            self._status, self._failure_reason = "SUMMARISING", None
            self._event(MeetingSummaryRequested, now)
            return "SUMMARISE"
        raise ConflictError(
            f"Only a failed meeting can be retried (status: {self._status})", "meetings.not_retryable"
        )

    def correct_transcript(self, now: datetime) -> None:
        """Only while nothing is working on the transcript."""
        if self._status not in ("READY", "FAILED_SUMMARY"):
            raise ConflictError(
                "The summary is being written; try again in a moment"
                if self.has_transcript
                else f"This meeting has no transcript to correct yet (status: {self._status})",
                "meetings.transcript_not_editable",
            )
        self._transcript_edited_at = now
        self._event(MeetingIndexable, now)

    def regenerate_summary(self, now: datetime) -> None:
        """Re-summarise from the current (corrected) transcript; decided action
        items survive, only undecided ones are replaced."""
        if self._status not in ("READY", "FAILED_SUMMARY"):
            raise ConflictError(
                f"The summary can be regenerated only once the meeting is processed (status: {self._status})",
                "meetings.summary_not_regenerable",
            )
        self._status, self._failure_reason = "SUMMARISING", None
        self._event(MeetingSummaryRequested, now)

    def update(self, now: datetime, *, title: str = _UNSET, recorded_at: datetime | None = _UNSET) -> None:
        changed = False
        if title is not _UNSET:
            new_title = validate_title(title)
            changed = new_title != self._title
            self._title = new_title
        if recorded_at is not _UNSET:
            self._recorded_at = recorded_at
        # Re-index only when there is an entry for the title to be part of.
        if changed and self.has_transcript:
            self._event(MeetingIndexable, now)
