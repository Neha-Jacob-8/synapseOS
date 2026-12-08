from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from synapseos.kernel import ActionItemId, MeetingId, UserId, WorkspaceScope
from synapseos.modules.meetings.domain import (
    ActionItem,
    Meeting,
    MeetingStatus,
    ProposedActionItem,
    TranscriptLine,
    TranscriptSegment,
)


@dataclass(frozen=True, slots=True)
class MeetingQuery:
    limit: int
    offset: int
    status: Sequence[MeetingStatus] | None = None
    search: str | None = None


@dataclass(frozen=True, slots=True)
class MeetingPage:
    items: list[Meeting]
    total: int


class MeetingRepository(ABC):
    """Scope-first. The transcript and action items are stored alongside the
    aggregate, in the same transaction, but read through their own queries."""

    @abstractmethod
    async def find_by_id(self, scope: WorkspaceScope, id: MeetingId) -> Meeting | None: ...

    @abstractmethod
    async def search(self, scope: WorkspaceScope, query: MeetingQuery) -> MeetingPage: ...

    @abstractmethod
    async def save(self, scope: WorkspaceScope, meeting: Meeting) -> None: ...

    @abstractmethod
    async def delete(self, scope: WorkspaceScope, id: MeetingId) -> bool: ...

    @abstractmethod
    async def find_transcript(self, scope: WorkspaceScope, id: MeetingId) -> list[TranscriptLine]: ...

    @abstractmethod
    async def save_transcript_correction(
        self, scope: WorkspaceScope, meeting: Meeting, position: int, text: str | None
    ) -> TranscriptLine | None:
        """`text` None reverts the line. The meeting row and its events commit
        with the line; None when there is no line at that position."""

    @abstractmethod
    async def find_for_worker(self, id: MeetingId, owner_id: UserId) -> Meeting | None: ...

    @abstractmethod
    async def find_transcript_for_worker(
        self, id: MeetingId, owner_id: UserId
    ) -> list[TranscriptSegment]: ...

    @abstractmethod
    async def save_from_worker(
        self,
        meeting: Meeting,
        *,
        transcript: Sequence[TranscriptSegment] | None = None,
        action_items: Sequence[ProposedActionItem] | None = None,
    ) -> None:
        """A transcript replaces the stored one; action items replace only the
        undecided ones — accepted and discarded items survive a regeneration."""


class ActionItemRepository(ABC):
    @abstractmethod
    async def list_for_meeting(self, scope: WorkspaceScope, meeting_id: MeetingId) -> list[ActionItem] | None:
        """None when the meeting is not in this workspace."""

    @abstractmethod
    async def find_by_id(
        self, scope: WorkspaceScope, meeting_id: MeetingId, id: ActionItemId
    ) -> ActionItem | None: ...

    @abstractmethod
    async def save(self, scope: WorkspaceScope, item: ActionItem) -> None: ...


@dataclass(frozen=True, slots=True)
class TranscriptionResult:
    detected_language: str | None
    duration_ms: float
    segments: list[TranscriptSegment]


class TranscriptionFailed(Exception):  # noqa: N818 — the pipeline's established name
    def __init__(self, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.message = message
        self.retryable = retryable


class Transcriber(ABC):
    @property
    @abstractmethod
    def is_available(self) -> bool: ...

    @abstractmethod
    async def transcribe(
        self, *, storage_key: str, mime_type: str, language_hint: str | None
    ) -> TranscriptionResult: ...


@dataclass(frozen=True, slots=True)
class MeetingSummary:
    summary: str
    key_points: list[str]
    action_items: list[ProposedActionItem]


class SummarisationFailed(Exception):  # noqa: N818
    def __init__(self, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.message = message
        self.retryable = retryable


class MeetingSummariser(ABC):
    @property
    @abstractmethod
    def is_available(self) -> bool: ...

    @abstractmethod
    async def summarise(
        self, *, title: str, recorded_at: datetime | None, segments: Sequence[TranscriptSegment]
    ) -> MeetingSummary: ...
