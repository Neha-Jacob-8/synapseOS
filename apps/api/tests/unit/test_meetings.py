from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest

from synapseos.infra.groq import GroqApiError, GroqClient
from synapseos.kernel import ConflictError, DomainError, FixedClock, MeetingId, UserId, ValidationError
from synapseos.modules.meetings.application.ports import (
    MeetingPage,
    MeetingRepository,
    MeetingSummariser,
    MeetingSummary,
    SummarisationFailed,
    Transcriber,
    TranscriptionFailed,
    TranscriptionResult,
)
from synapseos.modules.meetings.application.use_cases import ProcessMeetingStage
from synapseos.modules.meetings.domain import (
    MAX_AUDIO_BYTES,
    Meeting,
    MeetingIndexable,
    MeetingSummaryRequested,
    MeetingTranscriptionRequested,
    ProposedActionItem,
    RetryStage,
    TranscriptLine,
    TranscriptSegment,
    normalise_segments,
    transcript_text,
    validate_correction,
)
from synapseos.modules.meetings.infrastructure.summariser import (
    GroqMeetingSummariser,
    format_timestamp,
    parse_full_summary,
    parse_timestamp,
)

OWNER = UserId("44444444-4444-4444-8444-444444444444")
OTHER = UserId("55555555-5555-4555-8555-555555555555")
MEETING = MeetingId("11111111-1111-4111-8111-111111111111")
NOW = datetime(2026, 12, 1, 10, tzinfo=UTC)
LATER = datetime(2026, 12, 1, 11, tzinfo=UTC)


def register(**overrides: Any) -> Meeting:
    values: dict[str, Any] = {
        "id": MEETING,
        "owner_id": OWNER,
        "filename": "weekly-sync.m4a",
        "mime_type": "audio/x-m4a",
        "size_bytes": 1_000,
        "storage_key": "meetings/owner/meeting",
        "now": NOW,
        **overrides,
    }
    return Meeting.register(**values)


def code_of(action: Callable[[], object]) -> str:
    with pytest.raises(DomainError) as caught:
        action()
    return caught.value.code


def transcribed(duration_ms: float = 60_000) -> Meeting:
    meeting = register()
    meeting.confirm_uploaded(NOW)
    meeting.complete_transcription(
        detected_language="English", duration_ms=duration_ms, segment_count=3, now=NOW
    )
    meeting.pull_events()
    return meeting


def summarised() -> Meeting:
    meeting = transcribed()
    meeting.complete_summary(summary="Short.", key_points=[], now=NOW)
    meeting.pull_events()
    return meeting


def kinds(meeting: Meeting) -> list[type]:
    return [type(event) for event in meeting.pull_events()]


# ── Meeting ───────────────────────────────────────────────────────────────


def test_register_defaults_the_title_to_the_filename_without_its_extension() -> None:
    assert register().title == "weekly-sync"


def test_register_keeps_an_explicit_title_trimmed() -> None:
    assert register(title="  Q4 planning  ").title == "Q4 planning"


def test_register_rejects_a_blank_title_and_an_oversized_recording() -> None:
    assert code_of(lambda: register(title="   ")) == "meetings.title_required"
    assert code_of(lambda: register(size_bytes=MAX_AUDIO_BYTES + 1)) == "meetings.too_large"


def test_starts_awaiting_upload_with_no_transcript() -> None:
    meeting = register()
    assert meeting.status == "AWAITING_UPLOAD"
    assert not meeting.has_transcript


def test_requests_transcription_when_the_upload_is_confirmed_and_refuses_twice() -> None:
    meeting = register()
    meeting.confirm_uploaded(NOW)
    assert meeting.status == "TRANSCRIBING"
    assert kinds(meeting) == [MeetingTranscriptionRequested]
    assert code_of(lambda: meeting.confirm_uploaded(NOW)) == "meetings.already_uploaded"


def test_is_indexable_and_queues_its_summary_once_transcribed() -> None:
    meeting = register()
    meeting.confirm_uploaded(NOW)
    meeting.pull_events()
    meeting.complete_transcription(
        detected_language="English", duration_ms=61_234.6, segment_count=12, now=NOW
    )

    assert meeting.status == "SUMMARISING"
    assert meeting.has_transcript
    assert meeting.is_processing
    assert meeting.duration_ms == 61_235
    assert meeting.transcribed_at == NOW
    assert kinds(meeting) == [MeetingIndexable, MeetingSummaryRequested]


def test_becomes_ready_and_reindexable_once_summarised() -> None:
    meeting = transcribed()
    meeting.complete_summary(summary="Short.", key_points=["One"], now=NOW)
    assert meeting.status == "READY"
    assert not meeting.is_processing
    assert meeting.summarised_at == NOW
    assert kinds(meeting) == [MeetingIndexable]


def test_retries_only_a_failed_meeting_and_queues_a_fresh_job_when_it_does() -> None:
    meeting = register()
    meeting.confirm_uploaded(NOW)
    meeting.pull_events()
    assert code_of(lambda: meeting.retry(NOW)) == "meetings.not_retryable"

    meeting.fail_transcription("Not audio", NOW)
    meeting.pull_events()
    assert meeting.retry(NOW) == "TRANSCRIBE"
    assert meeting.status == "TRANSCRIBING"
    assert meeting.failure_reason is None
    # Without this event the retry would flip a status and nothing would run.
    assert kinds(meeting) == [MeetingTranscriptionRequested]


def test_a_retry_of_a_failed_summary_reruns_only_the_summary() -> None:
    meeting = transcribed()
    meeting.fail_summary("boom", NOW)
    meeting.pull_events()
    assert meeting.retry(NOW) == "SUMMARISE"
    assert meeting.status == "SUMMARISING"
    assert [event.event_name for event in meeting.pull_events()] == ["meetings.summary_requested"]


def test_update_reindexes_a_transcribed_meeting_only_when_its_title_changes() -> None:
    meeting = transcribed()
    meeting.update(NOW, title="Renamed")
    assert meeting.title == "Renamed"
    assert kinds(meeting) == [MeetingIndexable]

    meeting.update(NOW, title=meeting.title, recorded_at=NOW)
    assert meeting.recorded_at == NOW
    assert kinds(meeting) == []

    untranscribed = register()
    untranscribed.update(NOW, title="Renamed")
    assert kinds(untranscribed) == []


def test_corrections_mark_the_summary_outdated_and_reindex() -> None:
    meeting = summarised()
    assert not meeting.summary_outdated
    meeting.correct_transcript(LATER)
    assert meeting.transcript_edited_at == LATER
    assert meeting.summary_outdated
    assert kinds(meeting) == [MeetingIndexable]


def test_refuses_corrections_while_transcribing_or_summarising() -> None:
    meeting = register()
    meeting.confirm_uploaded(NOW)
    assert code_of(lambda: meeting.correct_transcript(NOW)) == "meetings.transcript_not_editable"
    meeting.complete_transcription(detected_language=None, duration_ms=1_000, segment_count=1, now=NOW)
    assert code_of(lambda: meeting.correct_transcript(NOW)) == "meetings.transcript_not_editable"


def test_regenerates_only_from_a_finished_meeting_queuing_the_summary_stage_alone() -> None:
    meeting = summarised()
    meeting.correct_transcript(LATER)
    meeting.pull_events()

    meeting.regenerate_summary(LATER)
    assert meeting.status == "SUMMARISING"
    assert kinds(meeting) == [MeetingSummaryRequested]
    assert code_of(lambda: meeting.regenerate_summary(LATER)) == "meetings.summary_not_regenerable"

    # A new summary written after the corrections is no longer outdated.
    meeting.complete_summary(summary="Corrected.", key_points=[], now=datetime(2026, 12, 1, 12, tzinfo=UTC))
    assert not meeting.summary_outdated


# ── Transcript ────────────────────────────────────────────────────────────


def test_normalises_provider_output_into_ordered_integer_non_empty_segments() -> None:
    segments = normalise_segments(
        [
            TranscriptSegment(5_000.4, 7_999.6, None, "  second   line "),
            TranscriptSegment(-20, 1_000, "  ", "first"),
            TranscriptSegment(3_000, 3_500, None, "   "),
            TranscriptSegment(9_000, 8_000, "Ana", "end before start"),
        ]
    )
    assert segments == [
        TranscriptSegment(0, 1_000, None, "first"),
        TranscriptSegment(5_000, 8_000, None, "second line"),
        TranscriptSegment(9_000, 9_000, "Ana", "end before start"),
    ]


def test_renders_plain_text_keeping_speaker_labels() -> None:
    text = transcript_text([TranscriptSegment(0, 1, None, "Hello."), TranscriptSegment(1, 2, "Ana", "Hi.")])
    assert text == "Hello.\nAna: Hi."


def test_validate_correction_normalises_whitespace_and_refuses_blank_or_oversized_lines() -> None:
    assert validate_correction("  Sam   will draft it. ") == "Sam will draft it."
    assert code_of(lambda: validate_correction("   ")) == "meetings.transcript_line_empty"
    assert code_of(lambda: validate_correction("x" * 2_001)) == "meetings.transcript_line_too_long"


# ── ProcessMeetingStage ───────────────────────────────────────────────────


class InMemoryMeetings(MeetingRepository):
    """Only the worker path; the HTTP paths are covered by integration tests."""

    def __init__(self) -> None:
        self.rows: dict[str, Meeting] = {}
        self.transcripts: dict[str, list[TranscriptSegment]] = {}
        self.action_items: dict[str, list[ProposedActionItem]] = {}
        self.events: list[str] = []
        self.saves = 0

    async def find_for_worker(self, id: MeetingId, owner_id: UserId) -> Meeting | None:
        meeting = self.rows.get(id)
        return meeting if meeting is not None and meeting.owner_id == owner_id else None

    async def find_transcript_for_worker(self, id: MeetingId, owner_id: UserId) -> list[TranscriptSegment]:
        meeting = self.rows.get(id)
        return self.transcripts.get(id, []) if meeting is not None and meeting.owner_id == owner_id else []

    async def save_from_worker(
        self,
        meeting: Meeting,
        *,
        transcript: Sequence[TranscriptSegment] | None = None,
        action_items: Sequence[ProposedActionItem] | None = None,
    ) -> None:
        self.events += [event.event_name for event in meeting.pull_events()]
        self.saves += 1
        self.rows[meeting.id] = meeting
        if transcript is not None:
            self.transcripts[meeting.id] = list(transcript)
        if action_items is not None:
            self.action_items[meeting.id] = list(action_items)

    async def find_by_id(self, *_: Any) -> Meeting | None:
        raise NotImplementedError

    async def search(self, *_: Any) -> MeetingPage:
        raise NotImplementedError

    async def save(self, *_: Any) -> None:
        raise NotImplementedError

    async def delete(self, *_: Any) -> bool:
        raise NotImplementedError

    async def find_transcript(self, *_: Any) -> list[TranscriptLine]:
        raise NotImplementedError

    async def save_transcript_correction(self, *_: Any) -> TranscriptLine | None:
        raise NotImplementedError


class FakeTranscriber(Transcriber):
    def __init__(self) -> None:
        self.available = True
        self.calls = 0
        self.outcome: TranscriptionResult | Exception = TranscriptionResult(
            detected_language="English",
            duration_ms=12_000,
            segments=[
                TranscriptSegment(6_000, 12_000, None, " and assign the follow-ups. "),
                TranscriptSegment(0, 6_000, None, "Let us review the roadmap"),
                TranscriptSegment(12_000, 12_500, None, ""),
            ],
        )

    @property
    def is_available(self) -> bool:
        return self.available

    async def transcribe(
        self, *, storage_key: str, mime_type: str, language_hint: str | None
    ) -> TranscriptionResult:
        self.calls += 1
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class FakeSummariser(MeetingSummariser):
    def __init__(self) -> None:
        self.available = True
        self.calls = 0
        self.outcome: MeetingSummary | Exception = MeetingSummary(
            summary="The team reviewed the roadmap.",
            key_points=["Roadmap reviewed"],
            action_items=[
                ProposedActionItem("Draft the rollback runbook", "Sam", "by Friday", 6_000),
                ProposedActionItem(" Draft the   rollback runbook ", None, None, None),
                ProposedActionItem("Book the review", None, None, 999_999_999),
            ],
        )

    @property
    def is_available(self) -> bool:
        return self.available

    async def summarise(
        self, *, title: str, recorded_at: datetime | None, segments: Sequence[TranscriptSegment]
    ) -> MeetingSummary:
        self.calls += 1
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class Stage:
    def __init__(self) -> None:
        self.meetings = InMemoryMeetings()
        self.transcriber = FakeTranscriber()
        self.summariser = FakeSummariser()
        self.process = ProcessMeetingStage(self.meetings, self.transcriber, self.summariser, FixedClock(NOW))

    def seed(self, *, confirm: bool = True) -> Meeting:
        meeting = register(filename="sync.mp3", mime_type="audio/mpeg", storage_key="meetings/owner/sync")
        if confirm:
            meeting.confirm_uploaded(NOW)
        meeting.pull_events()
        self.meetings.rows[meeting.id] = meeting
        return meeting

    def seed_transcribed(self) -> Meeting:
        meeting = self.seed()
        meeting.complete_transcription(
            detected_language="English", duration_ms=12_000, segment_count=1, now=NOW
        )
        meeting.pull_events()
        self.meetings.transcripts[meeting.id] = [
            TranscriptSegment(0, 6_000, None, "Sam will draft the rollback runbook by Friday.")
        ]
        return meeting

    async def run(self, stage: RetryStage, *, final: bool = False, owner: UserId = OWNER) -> str:
        return await self.process(meeting_id=MEETING, owner_id=owner, stage=stage, final_attempt=final)

    @property
    def meeting(self) -> Meeting:
        return self.meetings.rows[MEETING]


@pytest.fixture
def stage() -> Stage:
    return Stage()


async def test_stores_a_normalised_transcript_and_queues_the_summary_stage(stage: Stage) -> None:
    stage.seed()
    assert await stage.run("TRANSCRIBE") == "done"
    assert stage.meeting.status == "SUMMARISING"
    assert stage.meetings.events == ["meetings.indexable", "meetings.summary_requested"]
    assert stage.meeting.segment_count == 2
    assert stage.meeting.detected_language == "English"
    assert [s.text for s in stage.meetings.transcripts[MEETING]] == [
        "Let us review the roadmap",
        "and assign the follow-ups.",
    ]


async def test_transcription_is_idempotent_and_skips_unconfirmed_or_foreign_meetings(stage: Stage) -> None:
    stage.seed()
    await stage.run("TRANSCRIBE")
    assert await stage.run("TRANSCRIBE") == "skipped"
    assert stage.transcriber.calls == 1

    other = Stage()
    other.seed(confirm=False)
    assert await other.run("TRANSCRIBE") == "skipped"
    other.seed()
    assert await other.run("TRANSCRIBE", owner=OTHER) == "skipped"
    assert other.transcriber.calls == 0


async def test_leaves_a_transient_failure_transcribing_and_rethrows(stage: Stage) -> None:
    stage.seed()
    stage.transcriber.outcome = TranscriptionFailed("Transcription is rate limited right now", retryable=True)
    with pytest.raises(TranscriptionFailed, match="rate limited"):
        await stage.run("TRANSCRIBE")
    assert stage.meeting.status == "TRANSCRIBING"
    assert stage.meetings.saves == 0

    # ...and the retry genuinely runs rather than skipping.
    stage.transcriber.outcome = TranscriptionResult(None, 1_000, [])
    assert await stage.run("TRANSCRIBE") == "done"


async def test_marks_the_meeting_failed_once_the_last_attempt_is_spent(stage: Stage) -> None:
    stage.seed()
    stage.transcriber.outcome = ConnectionError("socket hang up")
    assert await stage.run("TRANSCRIBE", final=True) == "failed"
    assert stage.meeting.status == "FAILED_TRANSCRIPTION"
    # The raw error is for the logs, not the uploader.
    assert stage.meeting.failure_reason == "Transcription failed after several attempts. Try again later."


async def test_fails_a_permanent_error_immediately_with_its_own_message(stage: Stage) -> None:
    stage.seed()
    stage.transcriber.outcome = TranscriptionFailed(
        "This file could not be read as an audio recording", retryable=False
    )
    assert await stage.run("TRANSCRIBE") == "failed"
    assert stage.meeting.failure_reason == "This file could not be read as an audio recording"


async def test_fails_without_calling_the_provider_when_transcription_is_not_configured(stage: Stage) -> None:
    stage.seed()
    stage.transcriber.available = False
    assert await stage.run("TRANSCRIBE") == "failed"
    assert stage.transcriber.calls == 0
    assert "not configured" in (stage.meeting.failure_reason or "")


async def test_stores_the_summary_and_cleaned_up_action_items_then_marks_ready(stage: Stage) -> None:
    stage.seed_transcribed()
    assert await stage.run("SUMMARISE") == "done"
    meeting = stage.meeting
    assert (meeting.status, meeting.summary, meeting.key_points, meeting.summarised_at) == (
        "READY",
        "The team reviewed the roadmap.",
        ["Roadmap reviewed"],
        NOW,
    )
    # The duplicate is dropped, and a timestamp past the end of the recording
    # is not trusted.
    assert stage.meetings.action_items[MEETING] == [
        ProposedActionItem("Draft the rollback runbook", "Sam", "by Friday", 6_000),
        ProposedActionItem("Book the review", None, None, None),
    ]
    assert stage.meetings.events == ["meetings.indexable"]

    assert await stage.run("SUMMARISE") == "skipped"
    assert stage.summariser.calls == 1


async def test_keeps_the_meeting_summarising_on_a_retryable_error_while_attempts_remain(stage: Stage) -> None:
    stage.seed_transcribed()
    stage.summariser.outcome = SummarisationFailed("Summarisation is rate limited right now", retryable=True)
    with pytest.raises(SummarisationFailed, match="rate limited"):
        await stage.run("SUMMARISE")
    assert stage.meeting.status == "SUMMARISING"

    assert await stage.run("SUMMARISE", final=True) == "failed"
    assert (stage.meeting.status, stage.meeting.failure_reason) == (
        "FAILED_SUMMARY",
        "Summarisation is rate limited right now",
    )
    # The transcript survives a failed summary.
    assert stage.meeting.has_transcript


async def test_summary_fails_at_once_on_a_permanent_error_or_without_a_summariser(stage: Stage) -> None:
    stage.seed_transcribed()
    stage.summariser.outcome = SummarisationFailed(
        "The summarisation service rejected the API key", retryable=False
    )
    assert await stage.run("SUMMARISE") == "failed"
    assert stage.meeting.status == "FAILED_SUMMARY"

    unconfigured = Stage()
    unconfigured.seed_transcribed()
    unconfigured.summariser.available = False
    assert await unconfigured.run("SUMMARISE") == "failed"
    assert "not configured" in (unconfigured.meeting.failure_reason or "")


async def test_says_so_rather_than_inventing_a_summary_when_there_was_no_speech(stage: Stage) -> None:
    stage.seed_transcribed()
    stage.meetings.transcripts[MEETING] = []
    assert await stage.run("SUMMARISE") == "done"
    assert stage.meeting.summary == "No speech was detected in this recording."
    assert stage.meetings.action_items[MEETING] == []
    assert stage.summariser.calls == 0


# ── Summariser ────────────────────────────────────────────────────────────


def test_formats_and_parses_the_timestamps_the_model_sees_and_replies_with() -> None:
    assert format_timestamp(65_400) == "01:05"
    assert format_timestamp(3_723_000) == "1:02:03"
    assert parse_timestamp("[01:05]") == 65_000
    assert parse_timestamp("1:02:03") == 3_723_000
    assert parse_timestamp("about a minute in") is None
    assert parse_timestamp(65) is None


def test_parse_full_summary_validates_the_shape_rather_than_trusting_json_mode() -> None:
    parsed = parse_full_summary(
        'Here you go:\n```json\n{"summary": " Short. ", "keyPoints": ["A", "", 3], '
        '"actionItems": [{"description": "Do it", "assignee": "null", "due": "", "timestamp": "[00:42]"}, '
        '{"assignee": "Sam"}, "junk"]}\n```'
    )
    assert parsed == MeetingSummary("Short.", ["A"], [ProposedActionItem("Do it", None, None, 42_000)])


def test_parse_full_summary_raises_a_retryable_failure_for_a_reply_with_no_summary() -> None:
    with pytest.raises(SummarisationFailed) as caught:
        parse_full_summary('{"keyPoints": []}')
    assert caught.value.retryable


def scripted_groq(replies: list[str | int]) -> tuple[GroqClient, list[str]]:
    """A real GroqClient over a scripted transport: a string is a chat reply, an
    int an HTTP error status."""
    prompts: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"] == "Bearer gsk_test"
        prompts.append(json.loads(request.content)["messages"][1]["content"])
        reply = replies.pop(0)
        if isinstance(reply, int):
            return httpx.Response(reply, json={"error": {"message": "nope"}})
        return httpx.Response(200, json={"choices": [{"message": {"content": reply}}]})

    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return GroqClient("gsk_test", http=http), prompts


def test_is_unavailable_without_a_client() -> None:
    assert not GroqMeetingSummariser(None, "test-model").is_available


async def test_summarises_a_normal_meeting_in_one_request_with_timestamped_lines() -> None:
    client, prompts = scripted_groq(['{"summary": "Sync.", "keyPoints": [], "actionItems": []}'])
    result = await GroqMeetingSummariser(client, "test-model").summarise(
        title="Sync",
        recorded_at=None,
        segments=[TranscriptSegment(65_000, 70_000, None, "Sam will draft it.")],
    )
    assert result.summary == "Sync."
    assert len(prompts) == 1
    assert "[01:05] Sam will draft it." in prompts[0]


async def test_splits_a_long_meeting_into_parts_and_keeps_every_parts_action_items() -> None:
    # ~120k characters: over the single-request limit, so three parts.
    segments = [
        TranscriptSegment(index * 3_000, index * 3_000 + 2_500, None, f"Line {index} ".ljust(90, "x"))
        for index in range(1_200)
    ]
    client, prompts = scripted_groq(
        [
            '{"notes": ["Part one"], "actionItems": [{"description": "First", "timestamp": "00:30"}]}',
            '{"notes": ["Part two"], "actionItems": []}',
            '{"notes": ["Part three"], "actionItems": [{"description": "Last", "assignee": "Priya"}]}',
            '{"summary": "A long meeting.", "keyPoints": ["Three parts"]}',
        ]
    )
    result = await GroqMeetingSummariser(client, "test-model").summarise(
        title="All hands", recorded_at=None, segments=segments
    )
    assert len(prompts) == 4
    assert "part 1 of 3" in prompts[0]
    assert "- Part one\n- Part two\n- Part three" in prompts[3]
    assert result == MeetingSummary(
        "A long meeting.",
        ["Three parts"],
        [ProposedActionItem("First", None, None, 30_000), ProposedActionItem("Last", "Priya", None, None)],
    )


@pytest.fixture
def no_backoff(monkeypatch: pytest.MonkeyPatch) -> None:
    async def instant(_: float) -> None:
        return None

    monkeypatch.setattr("synapseos.infra.groq.asyncio.sleep", instant)


@pytest.mark.usefixtures("no_backoff")
async def test_the_client_retries_rate_limits_before_giving_up() -> None:
    client, prompts = scripted_groq([429, 503, '{"summary": "Fine.", "keyPoints": []}'])
    result = await GroqMeetingSummariser(client, "test-model").summarise(
        title="Sync", recorded_at=None, segments=[TranscriptSegment(0, 1, None, "Hi.")]
    )
    assert result.summary == "Fine."
    assert len(prompts) == 3


@pytest.mark.usefixtures("no_backoff")
@pytest.mark.parametrize(
    ("replies", "message", "retryable"),
    [
        ([401], "rejected the API key", False),
        ([404], "model is not available", False),
        ([413], "could not process this transcript", False),
        ([429, 429, 429], "rate limited", True),
        ([500, 500, 500], "unavailable", True),
        (["   "], "returned nothing", True),
    ],
)
async def test_maps_what_outlasts_the_retries_onto_retryable_or_permanent_failures(
    replies: list[str | int], message: str, retryable: bool
) -> None:
    client, _ = scripted_groq(replies)
    with pytest.raises(SummarisationFailed) as caught:
        await GroqMeetingSummariser(client, "test-model").summarise(
            title="Sync", recorded_at=None, segments=[TranscriptSegment(0, 1, None, "Hi.")]
        )
    assert message in caught.value.message
    assert caught.value.retryable is retryable


@pytest.mark.usefixtures("no_backoff")
async def test_the_client_error_never_carries_the_key() -> None:
    client, _ = scripted_groq([401])
    with pytest.raises(GroqApiError) as caught:
        await client.chat({"messages": [{}, {"content": "x"}]})
    assert caught.value.status == 401
    assert "gsk_test" not in str(caught.value)


def test_domain_errors_are_the_kernel_kinds() -> None:
    # The HTTP layer maps these to 400 and 409.
    assert isinstance(_raised(lambda: register(title=" ")), ValidationError)
    meeting = register()
    meeting.confirm_uploaded(NOW)
    assert isinstance(_raised(lambda: meeting.confirm_uploaded(NOW)), ConflictError)


def _raised(action: Callable[[], object]) -> DomainError:
    with pytest.raises(DomainError) as caught:
        action()
    return caught.value
