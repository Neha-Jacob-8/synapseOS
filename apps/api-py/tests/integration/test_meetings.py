"""Meetings through the full stack: real Postgres, real S3 storage (RustFS)
(the audio bucket), real guards, real outbox and search projection.

Only the transcriber and the summariser are doubles — the real ones send audio
and transcripts to a paid API. The adapter's own pieces (ffmpeg chunking,
response merging) are unit-tested against the real ffmpeg in
tests/unit/test_meetings_audio.py.
"""

from __future__ import annotations

from collections.abc import AsyncIterator, Sequence
from datetime import datetime
from typing import Any

import httpx
import pytest

from synapseos.kernel import AccessPolicy, AuthenticatedActor, MeetingId, UserId, WorkspaceScope
from synapseos.modules.meetings.application.ports import (
    MeetingSummariser,
    MeetingSummary,
    SummarisationFailed,
    Transcriber,
    TranscriptionFailed,
    TranscriptionResult,
)
from synapseos.modules.meetings.domain import ProposedActionItem, RetryStage, TranscriptSegment
from synapseos.modules.meetings.infrastructure.wiring import build_meetings
from tests.harness import API, Account, Harness, Org, org

RUNBOOK = "Sam will draft the rollback runbook by Friday."


def default_transcript() -> TranscriptionResult:
    return TranscriptionResult(
        detected_language="English",
        duration_ms=95_000,
        segments=[
            TranscriptSegment(0, 4_000, None, "Morning all, quick sync on the billing migration."),
            TranscriptSegment(4_000, 9_500, None, RUNBOOK),
        ],
    )


def default_summary() -> MeetingSummary:
    return MeetingSummary(
        summary="A quick sync on the billing migration, focused on rollback planning.",
        key_points=["Rollback planning is the priority"],
        action_items=[
            # A real colleague is called Sam. The task must still be the uploader's.
            ProposedActionItem("Draft the rollback runbook", "Sam", "by Friday", 4_000),
            ProposedActionItem("Confirm the cutover window with finance", None, None, None),
        ],
    )


class ScriptedTranscriber(Transcriber):
    def __init__(self) -> None:
        self.outcome: TranscriptionResult | Exception = default_transcript()
        self.calls = 0

    @property
    def is_available(self) -> bool:
        return True

    async def transcribe(
        self, *, storage_key: str, mime_type: str, language_hint: str | None
    ) -> TranscriptionResult:
        self.calls += 1
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class ScriptedSummariser(MeetingSummariser):
    def __init__(self) -> None:
        self.outcome: MeetingSummary | Exception = default_summary()

    @property
    def is_available(self) -> bool:
        return True

    async def summarise(
        self, *, title: str, recorded_at: datetime | None, segments: Sequence[TranscriptSegment]
    ) -> MeetingSummary:
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class Doubles:
    def __init__(self) -> None:
        self.transcriber = ScriptedTranscriber()
        self.summariser = ScriptedSummariser()


@pytest.fixture
async def doubles(harness: Harness) -> AsyncIterator[Doubles]:
    """The shared container's meetings services, rebuilt around the doubles
    for one test and put back afterwards."""
    container = harness.container
    original = container.meetings
    fresh = Doubles()
    container.meetings = build_meetings(
        settings=container.settings,
        db=container.engine,
        storage=container.audio_storage,
        queues=container.queues,
        clock=container.clock,
        tasks=container.tasks.use_cases,
        groq=None,
        transcriber=fresh.transcriber,
        summariser=fresh.summariser,
    )
    yield fresh
    container.meetings = original


@pytest.fixture
async def people(harness: Harness, doubles: Doubles) -> Org:
    return await org(harness, "meet-")


# ── Helpers ───────────────────────────────────────────────────────────────


async def upload_recording(harness: Harness, who: Account, **extra: str) -> str:
    """Reserve → PUT to the presigned URL → the id. What a browser does."""
    audio = b"ID3 pretend this is an mp3 recording of a meeting"
    ticket = await harness.http.post(
        f"{API}/meetings/upload-url",
        token=who.token,
        json={"filename": "billing-sync.mp3", "mimeType": "audio/mpeg", "sizeBytes": len(audio), **extra},
    )
    assert ticket.status_code == 201, ticket.text
    async with httpx.AsyncClient() as storage:
        put = await storage.put(
            ticket.json()["uploadUrl"], content=audio, headers={"Content-Type": "audio/mpeg"}
        )
    assert put.is_success, f"upload failed: {put.status_code}"
    return str(ticket.json()["meetingId"])


async def run_stage(
    harness: Harness, meeting_id: str, owner_id: str, stage: RetryStage, final: bool = True
) -> str:
    return await harness.container.meetings.process_stage(
        meeting_id=MeetingId(meeting_id), owner_id=UserId(owner_id), stage=stage, final_attempt=final
    )


async def transcribed_meeting(harness: Harness, who: Account) -> str:
    """Upload, confirm, and run the transcription stage the worker would run."""
    meeting_id = await upload_recording(harness, who)
    assert (
        await harness.http.post(f"{API}/meetings/{meeting_id}/confirm", token=who.token)
    ).status_code == 200
    await run_stage(harness, meeting_id, who.user_id, "TRANSCRIBE")
    return meeting_id


async def summarised_meeting(harness: Harness, who: Account) -> str:
    meeting_id = await transcribed_meeting(harness, who)
    assert await run_stage(harness, meeting_id, who.user_id, "SUMMARISE") == "done"
    return meeting_id


async def action_items_of(harness: Harness, who: Account, meeting_id: str) -> list[dict[str, Any]]:
    response = await harness.http.get(f"{API}/meetings/{meeting_id}/action-items", token=who.token)
    assert response.status_code == 200, response.text
    items: list[dict[str, Any]] = response.json()["items"]
    return items


async def index_via_worker(harness: Harness, meeting_id: str) -> None:
    """The real search projection, invoked as the queue would invoke it."""
    await harness.container.search.indexer.index_meeting(meeting_id)


async def event_names(harness: Harness, meeting_id: str) -> list[str]:
    rows = await harness.query(
        "SELECT event_name FROM outbox_events WHERE aggregate_id = :id ORDER BY occurred_at, ctid",
        id=meeting_id,
    )
    return [row["event_name"] for row in rows]


async def count(harness: Harness, sql: str, **params: Any) -> int:
    return int((await harness.query(sql, **params))[0]["n"])


def accept_path(meeting_id: str, item_id: str, action: str = "accept") -> str:
    return f"{API}/meetings/{meeting_id}/action-items/{item_id}/{action}"


# ── Upload and transcription ──────────────────────────────────────────────


async def test_uploads_to_the_audio_bucket_confirms_and_queues_transcription(
    harness: Harness, people: Org
) -> None:
    meeting_id = await upload_recording(
        harness, people.employee, title="Billing migration sync", language="en"
    )

    confirmed = await harness.http.post(f"{API}/meetings/{meeting_id}/confirm", token=people.employee.token)
    assert confirmed.status_code == 200
    body = confirmed.json()
    assert (body["title"], body["status"], body["isProcessing"], body["languageHint"]) == (
        "Billing migration sync",
        "TRANSCRIBING",
        True,
        "en",
    )

    # Recordings land in their own bucket, not alongside documents.
    row = (await harness.query("SELECT storage_key FROM meetings WHERE id = :id", id=meeting_id))[0]
    assert (await harness.container.audio_storage.head(row["storage_key"])).exists
    assert not (await harness.container.storage.head(row["storage_key"])).exists

    assert await event_names(harness, meeting_id) == ["meetings.transcription_requested"]


async def test_stores_the_transcript_and_serves_it_in_order_before_the_summary_exists(
    harness: Harness, people: Org
) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)

    meeting = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=people.employee.token)).json()
    assert {key: meeting[key] for key in ("status", "isProcessing", "hasTranscript", "summary")} == {
        "status": "SUMMARISING",
        "isProcessing": True,
        "hasTranscript": True,
        "summary": None,
    }
    assert (meeting["detectedLanguage"], meeting["durationMs"], meeting["segmentCount"]) == (
        "English",
        95_000,
        2,
    )

    transcript = await harness.http.get(
        f"{API}/meetings/{meeting_id}/transcript", token=people.employee.token
    )
    assert transcript.status_code == 200
    untouched = {"edited": False, "originalText": None, "editedAt": None}
    assert transcript.json()["segments"] == [
        {
            "position": 0,
            "startMs": 0,
            "endMs": 4_000,
            "speaker": None,
            "text": "Morning all, quick sync on the billing migration.",
            **untouched,
        },
        {"position": 1, "startMs": 4_000, "endMs": 9_500, "speaker": None, "text": RUNBOOK, **untouched},
    ]


async def test_does_not_duplicate_the_transcript_when_a_job_is_redelivered(
    harness: Harness, people: Org
) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    assert await run_stage(harness, meeting_id, people.employee.user_id, "TRANSCRIBE") == "skipped"
    n = await count(
        harness, "SELECT count(*) AS n FROM transcript_segments WHERE meeting_id = :id", id=meeting_id
    )
    assert n == 2


async def test_refuses_the_transcript_before_transcription_finishes(harness: Harness, people: Org) -> None:
    meeting_id = await upload_recording(harness, people.employee)
    await harness.http.post(f"{API}/meetings/{meeting_id}/confirm", token=people.employee.token)

    response = await harness.http.get(f"{API}/meetings/{meeting_id}/transcript", token=people.employee.token)
    assert response.status_code == 409
    assert response.json()["code"] == "meetings.transcript_not_ready"


async def test_refuses_to_confirm_when_nothing_was_uploaded(harness: Harness, people: Org) -> None:
    ticket = await harness.http.post(
        f"{API}/meetings/upload-url",
        token=people.employee.token,
        json={"filename": "never-sent.m4a", "mimeType": "audio/x-m4a", "sizeBytes": 1_234},
    )
    response = await harness.http.post(
        f"{API}/meetings/{ticket.json()['meetingId']}/confirm", token=people.employee.token
    )
    assert response.status_code == 409
    assert response.json()["code"] == "meetings.upload_missing"


async def test_rejects_an_unsupported_type_and_an_oversized_recording_before_issuing_a_url(
    harness: Harness, people: Org
) -> None:
    pdf = await harness.http.post(
        f"{API}/meetings/upload-url",
        token=people.employee.token,
        json={"filename": "notes.pdf", "mimeType": "application/pdf", "sizeBytes": 100},
    )
    assert pdf.status_code == 400

    huge = await harness.http.post(
        f"{API}/meetings/upload-url",
        token=people.employee.token,
        json={"filename": "all-hands.mp4", "mimeType": "video/mp4", "sizeBytes": 600 * 1024 * 1024},
    )
    assert huge.status_code == 400
    assert await count(harness, "SELECT count(*) AS n FROM meetings") == 0


async def test_rejects_a_malformed_language_and_meeting_id(harness: Harness, people: Org) -> None:
    bad_language = await harness.http.post(
        f"{API}/meetings/upload-url",
        token=people.employee.token,
        json={"filename": "a.mp3", "mimeType": "audio/mpeg", "sizeBytes": 10, "language": "English"},
    )
    assert bad_language.status_code == 400

    response = await harness.http.get(f"{API}/meetings/not-a-uuid", token=people.employee.token)
    assert response.status_code == 400
    assert response.json()["code"] == "request.invalid_meeting_id"


# ── Failure and retry ─────────────────────────────────────────────────────


async def test_shows_a_permanent_failure_and_a_retry_queues_a_fresh_job(
    harness: Harness, people: Org, doubles: Doubles
) -> None:
    doubles.transcriber.outcome = TranscriptionFailed(
        "This file could not be read as an audio or video recording", retryable=False
    )
    token = people.employee.token
    meeting_id = await upload_recording(harness, people.employee)
    await harness.http.post(f"{API}/meetings/{meeting_id}/confirm", token=token)
    assert (
        await run_stage(harness, meeting_id, people.employee.user_id, "TRANSCRIBE", final=False) == "failed"
    )

    failed = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=token)).json()
    assert failed["status"] == "FAILED_TRANSCRIPTION"
    assert failed["failureReason"] == "This file could not be read as an audio or video recording"

    retried = await harness.http.post(f"{API}/meetings/{meeting_id}/retry", token=token)
    assert retried.status_code == 200
    assert retried.json()["status"] == "TRANSCRIBING"

    # Two requests → two outbox rows → two distinct jobs. The second is what
    # makes the retry actually run.
    assert (await event_names(harness, meeting_id)).count("meetings.transcription_requested") == 2

    doubles.transcriber.outcome = default_transcript()
    assert await run_stage(harness, meeting_id, people.employee.user_id, "TRANSCRIBE") == "done"


async def test_refuses_to_retry_a_meeting_that_has_not_failed(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    response = await harness.http.post(f"{API}/meetings/{meeting_id}/retry", token=people.employee.token)
    assert response.status_code == 409


async def test_the_pipeline_runs_end_to_end_through_relay_and_worker(
    harness: Harness, people: Org, doubles: Doubles
) -> None:
    meeting_id = await upload_recording(harness, people.employee)
    await harness.http.post(f"{API}/meetings/{meeting_id}/confirm", token=people.employee.token)

    container = harness.container
    worker = container.meetings.worker
    assert await container.relay.drain() == 1  # transcription_requested
    assert await worker.run_until_idle() == 1
    # indexable → search queue, summary_requested → this queue.
    assert await container.relay.drain() == 2
    assert await worker.run_until_idle() == 1

    meeting = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=people.employee.token)).json()
    assert meeting["status"] == "READY"
    assert len(await action_items_of(harness, people.employee, meeting_id)) == 2
    assert doubles.transcriber.calls == 1


# ── Search ────────────────────────────────────────────────────────────────


async def test_finds_a_meeting_by_what_was_said_in_it(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    await index_via_worker(harness, meeting_id)

    response = await harness.http.get(
        f"{API}/search", token=people.employee.token, params={"q": "rollback runbook", "type": "MEETING"}
    )
    assert response.status_code == 200
    hits = response.json()["hits"]
    assert [(h["entityType"], h["entityId"], h["title"]) for h in hits] == [
        ("MEETING", meeting_id, "billing-sync")
    ]


async def test_never_surfaces_a_colleagues_meeting(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.colleague)
    await index_via_worker(harness, meeting_id)

    response = await harness.http.get(f"{API}/search", token=people.employee.token, params={"q": "rollback"})
    assert response.json()["hits"] == []


async def test_records_a_reindex_when_a_transcribed_meeting_is_renamed_and_removal_on_delete(
    harness: Harness, people: Org
) -> None:
    token = people.employee.token
    meeting_id = await transcribed_meeting(harness, people.employee)

    renamed = await harness.http.patch(
        f"{API}/meetings/{meeting_id}", token=token, json={"title": "Billing cutover"}
    )
    assert renamed.status_code == 200
    assert renamed.json()["title"] == "Billing cutover"

    assert (await harness.http.delete(f"{API}/meetings/{meeting_id}", token=token)).status_code == 204
    assert await event_names(harness, meeting_id) == [
        "meetings.transcription_requested",
        "meetings.indexable",
        "meetings.summary_requested",
        "meetings.indexable",
        "meetings.deleted",
    ]


# ── Summary and action items ──────────────────────────────────────────────


async def test_summarises_the_meeting_and_proposes_action_items_with_where_they_were_said(
    harness: Harness, people: Org
) -> None:
    meeting_id = await summarised_meeting(harness, people.employee)

    meeting = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=people.employee.token)).json()
    assert meeting["status"] == "READY"
    assert meeting["isProcessing"] is False
    assert meeting["summary"] == "A quick sync on the billing migration, focused on rollback planning."
    assert meeting["keyPoints"] == ["Rollback planning is the priority"]
    assert meeting["summarisedAt"] is not None

    first, second = await action_items_of(harness, people.employee, meeting_id)
    assert {key: first[key] for key in ("position", "description", "assigneeName", "dueHint")} == {
        "position": 0,
        "description": "Draft the rollback runbook",
        "assigneeName": "Sam",
        "dueHint": "by Friday",
    }
    assert (first["sourceStartMs"], first["status"], first["taskId"]) == (4_000, "PROPOSED", None)
    assert (second["position"], second["description"]) == (1, "Confirm the cutover window with finance")


async def test_accepting_an_item_assigned_to_a_named_colleague_creates_the_task_in_the_uploaders_workspace(
    harness: Harness, people: Org
) -> None:
    # §1.3 invariant 2, and the Phase 6 regression test. Sam is a real
    # colleague here, and the transcript gives Sam the work.
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)

    accepted = await harness.http.post(
        accept_path(meeting_id, item["id"]), token=people.employee.token, json={}
    )
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["status"] == "ACCEPTED"

    task = (
        await harness.query(
            "SELECT owner_id, title, description, created_from_action_item_id FROM tasks WHERE id = :id",
            id=accepted.json()["taskId"],
        )
    )[0]
    assert task["owner_id"] == people.employee.user_id
    assert task["title"] == "Draft the rollback runbook"
    assert task["created_from_action_item_id"] == item["id"]
    assert "Mentioned for: Sam" in task["description"]
    assert "Due (as said): by Friday" in task["description"]

    assert (await harness.http.get(f"{API}/tasks", token=people.employee.token)).json()["total"] == 1
    assert (await harness.http.get(f"{API}/tasks", token=people.colleague.token)).json()["total"] == 0


async def test_edit_then_accept_changes_the_task_not_the_meeting_record(
    harness: Harness, people: Org
) -> None:
    meeting_id = await summarised_meeting(harness, people.employee)
    _, item = await action_items_of(harness, people.employee, meeting_id)

    accepted = await harness.http.post(
        accept_path(meeting_id, item["id"]),
        token=people.employee.token,
        json={
            "title": "Agree cutover window with finance",
            "priority": "HIGH",
            "dueAt": "2026-12-11T17:00:00.000Z",
            "description": None,
        },
    )
    assert accepted.status_code == 200

    task = (
        await harness.http.get(f"{API}/tasks/{accepted.json()['taskId']}", token=people.employee.token)
    ).json()
    assert (task["title"], task["priority"], task["dueAt"], task["description"]) == (
        "Agree cutover window with finance",
        "HIGH",
        "2026-12-11T17:00:00.000Z",
        None,
    )
    assert accepted.json()["description"] == "Confirm the cutover window with finance"


async def test_never_creates_a_second_task_for_the_same_item(harness: Harness, people: Org) -> None:
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)

    path = accept_path(meeting_id, item["id"])
    assert (await harness.http.post(path, token=people.employee.token, json={})).status_code == 200
    again = await harness.http.post(path, token=people.employee.token, json={})
    assert again.status_code == 409
    assert again.json()["code"] == "meetings.action_item_already_accepted"
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == 1


async def test_recovers_from_a_crash_between_creating_the_task_and_marking_the_item(
    harness: Harness, people: Org
) -> None:
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)

    # The first attempt got as far as the task, then died.
    container = harness.container
    employee = UserId(people.employee.user_id)
    scope = await WorkspaceScope.authorize(
        actor=AuthenticatedActor(employee, "EMPLOYEE"),
        subject_user_id=employee,
        policy=AccessPolicy(),
        directory=container.identity.subject_directory,
        audit=container.audit.trail,
    )
    orphan = await container.tasks.use_cases.create(
        scope, title="Draft the rollback runbook", created_from_action_item_id=item["id"]
    )

    retried = await harness.http.post(
        accept_path(meeting_id, item["id"]), token=people.employee.token, json={}
    )
    assert retried.status_code == 200
    assert retried.json()["taskId"] == orphan.id
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == 1


async def test_discards_an_item_can_still_accept_it_later_and_refuses_to_discard_an_accepted_one(
    harness: Harness, people: Org
) -> None:
    token = people.employee.token
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)

    discarded = (await harness.http.post(accept_path(meeting_id, item["id"], "discard"), token=token)).json()
    assert (discarded["status"], discarded["taskId"]) == ("DISCARDED", None)
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == 0

    accepted = await harness.http.post(accept_path(meeting_id, item["id"]), token=token, json={})
    assert accepted.json()["status"] == "ACCEPTED"
    assert (
        await harness.http.post(accept_path(meeting_id, item["id"], "discard"), token=token)
    ).status_code == 409


async def test_deleting_the_task_leaves_the_action_item_history_intact(harness: Harness, people: Org) -> None:
    token = people.employee.token
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)
    accepted = await harness.http.post(accept_path(meeting_id, item["id"]), token=token, json={})

    assert (
        await harness.http.delete(f"{API}/tasks/{accepted.json()['taskId']}", token=token)
    ).status_code == 204

    after, _ = await action_items_of(harness, people.employee, meeting_id)
    assert (after["id"], after["description"], after["status"], after["taskId"]) == (
        item["id"],
        "Draft the rollback runbook",
        "ACCEPTED",
        None,
    )


async def test_deleting_the_meeting_keeps_the_tasks_made_from_it(harness: Harness, people: Org) -> None:
    token = people.employee.token
    meeting_id = await summarised_meeting(harness, people.employee)
    item, _ = await action_items_of(harness, people.employee, meeting_id)
    accepted = await harness.http.post(accept_path(meeting_id, item["id"]), token=token, json={})

    assert (await harness.http.delete(f"{API}/meetings/{meeting_id}", token=token)).status_code == 204

    task = (
        await harness.query(
            "SELECT created_from_action_item_id FROM tasks WHERE id = :id", id=accepted.json()["taskId"]
        )
    )[0]
    assert task["created_from_action_item_id"] is None
    assert await count(harness, "SELECT count(*) AS n FROM action_items") == 0


async def test_a_failed_summary_keeps_the_transcript_and_a_retry_reruns_only_the_summary(
    harness: Harness, people: Org, doubles: Doubles
) -> None:
    token = people.employee.token
    meeting_id = await transcribed_meeting(harness, people.employee)
    doubles.summariser.outcome = SummarisationFailed(
        "Summarisation is rate limited right now", retryable=True
    )
    assert await run_stage(harness, meeting_id, people.employee.user_id, "SUMMARISE") == "failed"

    failed = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=token)).json()
    assert (failed["status"], failed["hasTranscript"]) == ("FAILED_SUMMARY", True)
    assert (await harness.http.get(f"{API}/meetings/{meeting_id}/transcript", token=token)).status_code == 200

    retried = await harness.http.post(f"{API}/meetings/{meeting_id}/retry", token=token)
    assert retried.json()["status"] == "SUMMARISING"
    assert (await event_names(harness, meeting_id)).count("meetings.summary_requested") == 2

    doubles.summariser.outcome = default_summary()
    assert await run_stage(harness, meeting_id, people.employee.user_id, "SUMMARISE") == "done"
    # Transcribed once, however many times the summary ran.
    assert doubles.transcriber.calls == 1


async def test_makes_the_summary_searchable(harness: Harness, people: Org) -> None:
    meeting_id = await summarised_meeting(harness, people.employee)
    await index_via_worker(harness, meeting_id)

    response = await harness.http.get(
        f"{API}/search", token=people.employee.token, params={"q": "rollback planning", "type": "MEETING"}
    )
    assert [hit["entityId"] for hit in response.json()["hits"]] == [meeting_id]


async def test_keeps_a_colleagues_action_items_out_of_reach(harness: Harness, people: Org) -> None:
    meeting_id = await summarised_meeting(harness, people.colleague)
    item, _ = await action_items_of(harness, people.colleague, meeting_id)

    listing = await harness.http.get(f"{API}/meetings/{meeting_id}/action-items", token=people.employee.token)
    assert listing.status_code == 404
    accept = await harness.http.post(
        accept_path(meeting_id, item["id"]), token=people.employee.token, json={}
    )
    assert accept.status_code == 404
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == 0


# ── Transcript corrections ────────────────────────────────────────────────


async def line_of(harness: Harness, who: Account, meeting_id: str, position: int) -> dict[str, Any]:
    response = await harness.http.get(f"{API}/meetings/{meeting_id}/transcript", token=who.token)
    line: dict[str, Any] = response.json()["segments"][position]
    return line


async def test_corrects_a_line_keeps_the_original_reindexes_and_reverts(
    harness: Harness, people: Org
) -> None:
    token = people.employee.token
    meeting_id = await summarised_meeting(harness, people.employee)
    path = f"{API}/meetings/{meeting_id}/transcript/segments/1"

    corrected = await harness.http.patch(
        path, token=token, json={"text": "  Sam will draft the  failback runbook by Friday. "}
    )
    assert corrected.status_code == 200, corrected.text
    body = corrected.json()
    assert (body["position"], body["text"], body["edited"], body["originalText"], body["startMs"]) == (
        1,
        "Sam will draft the failback runbook by Friday.",
        True,
        RUNBOOK,
        4_000,
    )

    # A second correction keeps the MACHINE original, not the first edit.
    second = await harness.http.patch(
        path, token=token, json={"text": "Sam drafts the failback runbook by Friday."}
    )
    assert second.status_code == 200
    line = await line_of(harness, people.employee, meeting_id, 1)
    assert (line["text"], line["originalText"]) == ("Sam drafts the failback runbook by Friday.", RUNBOOK)

    meeting = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=token)).json()
    assert meeting["summaryOutdated"] is True
    assert meeting["transcriptEditedAt"] is not None

    # Search finds the corrected word once the re-index event is processed.
    assert (await event_names(harness, meeting_id))[-1] == "meetings.indexable"
    await index_via_worker(harness, meeting_id)
    hits = await harness.http.get(f"{API}/search", token=token, params={"q": "failback", "type": "MEETING"})
    assert [hit["entityId"] for hit in hits.json()["hits"]] == [meeting_id]

    reverted = await harness.http.post(f"{path}/revert", token=token)
    assert reverted.status_code == 200
    body = reverted.json()
    assert (body["text"], body["edited"], body["originalText"], body["editedAt"]) == (
        RUNBOOK,
        False,
        None,
        None,
    )


async def test_refuses_edits_while_processing_blank_lines_unknown_lines_and_other_people(
    harness: Harness, people: Org
) -> None:
    token = people.employee.token
    summarising = await transcribed_meeting(harness, people.employee)
    busy = await harness.http.patch(
        f"{API}/meetings/{summarising}/transcript/segments/0", token=token, json={"text": "x"}
    )
    assert busy.status_code == 409
    assert busy.json()["code"] == "meetings.transcript_not_editable"

    meeting_id = await summarised_meeting(harness, people.employee)
    segments = f"{API}/meetings/{meeting_id}/transcript/segments"
    assert (await harness.http.patch(f"{segments}/0", token=token, json={"text": "   "})).status_code == 400
    assert (await harness.http.patch(f"{segments}/99", token=token, json={"text": "x"})).status_code == 404
    negative = await harness.http.patch(f"{segments}/-1", token=token, json={"text": "x"})
    assert negative.status_code == 400
    assert negative.json()["code"] == "request.invalid_position"
    assert (await harness.http.patch(f"{segments}/1.5", token=token, json={"text": "x"})).status_code == 400
    other = await harness.http.patch(f"{segments}/0", token=people.colleague.token, json={"text": "Mine now"})
    assert other.status_code == 404
    assert (await line_of(harness, people.employee, meeting_id, 0))["edited"] is False


async def test_regenerates_the_summary_keeping_decided_action_items_and_their_tasks(
    harness: Harness, people: Org, doubles: Doubles
) -> None:
    token = people.employee.token
    meeting_id = await summarised_meeting(harness, people.employee)
    runbook, cutover = await action_items_of(harness, people.employee, meeting_id)
    accepted = await harness.http.post(accept_path(meeting_id, runbook["id"]), token=token, json={})
    assert accepted.status_code == 200

    corrected = await harness.http.patch(
        f"{API}/meetings/{meeting_id}/transcript/segments/1",
        token=token,
        json={"text": "Sam will draft the failback runbook by Friday."},
    )
    assert corrected.status_code == 200

    regenerated = await harness.http.post(f"{API}/meetings/{meeting_id}/regenerate-summary", token=token)
    assert regenerated.status_code == 200, regenerated.text
    assert (regenerated.json()["status"], regenerated.json()["isProcessing"]) == ("SUMMARISING", True)
    again = await harness.http.post(f"{API}/meetings/{meeting_id}/regenerate-summary", token=token)
    assert again.status_code == 409

    # The new summary repeats the accepted item and proposes a new one.
    doubles.summariser.outcome = MeetingSummary(
        summary="Billing sync: failback planning.",
        key_points=["Failback runbook due Friday"],
        action_items=[
            ProposedActionItem("Draft the rollback runbook", "Sam", "by Friday", 4_000),
            ProposedActionItem("Book the release retro", None, None, None),
        ],
    )
    assert await run_stage(harness, meeting_id, people.employee.user_id, "SUMMARISE") == "done"
    # A redelivered job changes nothing.
    assert await run_stage(harness, meeting_id, people.employee.user_id, "SUMMARISE") == "skipped"

    items = await action_items_of(harness, people.employee, meeting_id)
    assert [(item["description"], item["status"]) for item in items] == [
        ("Draft the rollback runbook", "ACCEPTED"),
        ("Book the release retro", "PROPOSED"),
    ]
    # The accepted item is the SAME row, still linked to its task.
    assert (items[0]["id"], items[0]["taskId"]) == (runbook["id"], accepted.json()["taskId"])
    assert all(item["id"] != cutover["id"] for item in items)
    assert items[1]["position"] == 1  # numbered after the kept item

    meeting = (await harness.http.get(f"{API}/meetings/{meeting_id}", token=token)).json()
    assert (meeting["status"], meeting["summary"], meeting["summaryOutdated"]) == (
        "READY",
        "Billing sync: failback planning.",
        False,
    )
    assert doubles.transcriber.calls == 1  # never re-transcribed


# ── Listing ───────────────────────────────────────────────────────────────


async def test_lists_most_recent_first_and_filters_by_status_and_title(harness: Harness, people: Org) -> None:
    token = people.employee.token
    older = await upload_recording(
        harness, people.employee, title="Planning", recordedAt="2026-01-05T10:00:00Z"
    )
    newer = await upload_recording(harness, people.employee, title="Retro", recordedAt="2026-02-05T10:00:00Z")
    undated = await upload_recording(harness, people.employee, title="Planning follow-up")
    await harness.http.post(f"{API}/meetings/{older}/confirm", token=token)

    listing = (await harness.http.get(f"{API}/meetings", token=token)).json()
    assert [m["id"] for m in listing["items"]] == [newer, older, undated]
    assert (listing["total"], listing["limit"], listing["offset"]) == (3, 25, 0)

    by_status = await harness.http.get(f"{API}/meetings", token=token, params={"status": "TRANSCRIBING"})
    assert [m["id"] for m in by_status.json()["items"]] == [older]
    by_title = await harness.http.get(f"{API}/meetings", token=token, params={"search": "planning"})
    assert [m["id"] for m in by_title.json()["items"]] == [older, undated]


# ── Cross-workspace isolation ─────────────────────────────────────────────


async def test_hides_a_colleagues_meeting_from_every_path(harness: Harness, people: Org) -> None:
    token = people.employee.token
    meeting_id = await transcribed_meeting(harness, people.colleague)

    for suffix in ("", "/transcript", "/audio-url"):
        response = await harness.http.get(f"{API}/meetings/{meeting_id}{suffix}", token=token)
        assert response.status_code == 404, suffix
    patched = await harness.http.patch(
        f"{API}/meetings/{meeting_id}", token=token, json={"title": "Mine now"}
    )
    assert patched.status_code == 404
    assert (await harness.http.delete(f"{API}/meetings/{meeting_id}", token=token)).status_code == 404
    assert (await harness.http.get(f"{API}/meetings", token=token)).json()["total"] == 0


async def test_refuses_an_admin_reading_an_employee_workspace(harness: Harness, people: Org) -> None:
    response = await harness.http.get(
        f"{API}/meetings", token=people.admin.token, params={"subjectUserId": people.employee.user_id}
    )
    # 404, not 403: the refusal does not confirm the workspace exists.
    assert response.status_code == 404


async def test_lets_hr_read_with_elevated_access_and_audits_it(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    await harness.query("DELETE FROM audit_entries RETURNING id")

    response = await harness.http.get(
        f"{API}/meetings/{meeting_id}/transcript",
        token=people.hr.token,
        params={"subjectUserId": people.employee.user_id, "justification": "Grievance review"},
    )
    assert response.status_code == 200
    entries = await harness.query(
        "SELECT justification FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    )
    assert [entry["justification"] for entry in entries] == ["Grievance review"]


# ── Playback and delete ───────────────────────────────────────────────────


async def test_issues_a_working_audio_url(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    link = await harness.http.get(f"{API}/meetings/{meeting_id}/audio-url", token=people.employee.token)
    assert link.status_code == 200

    async with httpx.AsyncClient() as storage:
        audio = await storage.get(link.json()["url"])
    assert audio.is_success
    assert b"pretend this is an mp3" in audio.content


async def test_removes_the_row_the_transcript_and_the_recording(harness: Harness, people: Org) -> None:
    meeting_id = await transcribed_meeting(harness, people.employee)
    row = (await harness.query("SELECT storage_key FROM meetings WHERE id = :id", id=meeting_id))[0]

    assert (
        await harness.http.delete(f"{API}/meetings/{meeting_id}", token=people.employee.token)
    ).status_code == 204
    assert await count(harness, "SELECT count(*) AS n FROM meetings") == 0
    assert await count(harness, "SELECT count(*) AS n FROM transcript_segments") == 0
    assert not (await harness.container.audio_storage.head(row["storage_key"])).exists


async def test_requires_authentication(harness: Harness) -> None:
    assert (await harness.http.get(f"{API}/meetings")).status_code == 401
