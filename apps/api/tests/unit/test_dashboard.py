from __future__ import annotations

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
import pytest

from synapseos.infra.groq import GroqClient
from synapseos.infra.jobs import Job
from synapseos.kernel import iso
from synapseos.modules.dashboard.domain import (
    DashboardData,
    PipelineCounts,
    ProjectedTask,
    Recommendation,
    tasks_fingerprint,
    view_of,
)
from synapseos.modules.dashboard.infrastructure.prioritiser import (
    GroqTaskPrioritiser,
    PrioritisationError,
    parse_recommendations,
)
from synapseos.modules.dashboard.infrastructure.projection_worker import DashboardProjectionHandler
from synapseos.modules.dashboard.infrastructure.sql_dashboard import decode_data, encode_data

NOW = datetime(2026, 12, 2, 15, tzinfo=UTC)  # a Wednesday afternoon, UTC
HOUR = timedelta(hours=1)


def task(id: str, due_at: str | None, **extra: Any) -> ProjectedTask:
    return ProjectedTask(
        id=id,
        title=extra.get("title", f"Task {id}"),
        status=extra.get("status", "TODO"),
        priority=extra.get("priority", "MEDIUM"),
        due_at=due_at,
    )


def data(open_tasks: list[ProjectedTask], recent_completions: list[str] | None = None) -> DashboardData:
    return DashboardData(
        open_tasks=tuple(open_tasks),
        open_task_count=len(open_tasks),
        recent_completions=tuple(recent_completions or []),
        recent_meetings=(),
        recent_documents=(),
        undecided_action_items=0,
        processing=PipelineCounts(0, 0),
        failed=PipelineCounts(0, 0),
    )


# ── view_of ───────────────────────────────────────────────────────────────


def test_works_out_overdue_today_and_this_week_against_the_clock_not_the_projection() -> None:
    view = view_of(
        data(
            [
                task("late", iso(NOW - HOUR)),
                task("tonight", iso(NOW + 2 * HOUR), status="IN_PROGRESS"),
                task("friday", "2026-12-04T09:00:00.000Z"),
                task("next-month", "2027-01-04T09:00:00.000Z"),
                task("undated", None),
            ]
        ),
        NOW,
        NOW,
    )

    t = view.tasks
    assert (t.open, t.in_progress, t.overdue, t.due_today, t.due_this_week, t.completed_this_week) == (
        5,
        1,
        1,
        1,
        2,
        0,
    )
    assert [(item.task.id, item.overdue) for item in view.upcoming_tasks] == [
        ("late", True),
        ("tonight", False),
        ("friday", False),
        ("next-month", False),
        ("undated", False),
    ]


def test_counts_completions_in_the_last_seven_days_only() -> None:
    view = view_of(
        data([], ["2026-12-01T10:00:00.000Z", "2026-11-26T10:00:00.000Z", "2026-11-20T10:00:00.000Z"]),
        NOW,
        NOW,
    )
    assert view.tasks.completed_this_week == 2


def test_the_same_snapshot_read_a_day_later_shows_yesterdays_due_task_as_overdue() -> None:
    snapshot = data([task("a", "2026-12-02T18:00:00.000Z")])
    assert view_of(snapshot, NOW, NOW).tasks.overdue == 0
    assert view_of(snapshot, NOW, datetime(2026, 12, 3, 9, tzinfo=UTC)).tasks.overdue == 1


def test_shows_at_most_five_upcoming_tasks() -> None:
    view = view_of(data([task(str(n), None) for n in range(8)]), NOW, NOW)
    assert len(view.upcoming_tasks) == 5
    assert view.tasks.open == 8


# ── tasks_fingerprint ─────────────────────────────────────────────────────


def test_the_fingerprint_ignores_order_but_changes_with_anything_a_recommendation_reasons_about() -> None:
    a = task("a", None)
    b = task("b", "2026-12-04T09:00:00.000Z")
    base = tasks_fingerprint([a, b])

    assert tasks_fingerprint([b, a]) == base
    assert tasks_fingerprint([a, replace(b, priority="URGENT")]) != base
    assert tasks_fingerprint([a, replace(b, due_at=None)]) != base
    assert tasks_fingerprint([a, replace(b, title="Renamed")]) != base
    assert tasks_fingerprint([a]) != base


def test_the_fingerprint_matches_the_typescript_implementation_bit_for_bit() -> None:
    """Values produced by the TypeScript function. A snapshot written by
    either implementation must be judged stale or fresh the same way."""
    a = task("a", None)
    b = task(
        "b", "2026-12-04T09:00:00.000Z", title="Réunion 📅 prep", status="IN_PROGRESS", priority="URGENT"
    )
    # JavaScript sorts by UTF-16 code unit: the astral character (a surrogate
    # pair from 0xD83D) sorts BEFORE U+FF5E, unlike a code-point sort.
    c = task(chr(0xFF5E), None, title="x", priority="LOW")
    d = task("\U0001f600", None, title="y", priority="LOW")

    assert tasks_fingerprint([]) == "0-811c9dc501000193"
    assert tasks_fingerprint([a, b]) == "2-47ef5502be397592"
    assert tasks_fingerprint([c, d]) == "2-b24ab6d3f1451f27"


# ── The stored JSON ───────────────────────────────────────────────────────


def test_the_stored_json_is_the_camel_case_shape_and_round_trips() -> None:
    snapshot = data([task("a", "2026-12-04T09:00:00.000Z")], ["2026-12-01T10:00:00.000Z"])
    encoded = encode_data(snapshot)
    assert encoded["openTasks"] == [
        {
            "id": "a",
            "title": "Task a",
            "status": "TODO",
            "priority": "MEDIUM",
            "dueAt": "2026-12-04T09:00:00.000Z",
        }
    ]
    assert set(encoded) == {
        "openTasks",
        "openTaskCount",
        "recentCompletions",
        "recentMeetings",
        "recentDocuments",
        "undecidedActionItems",
        "processing",
        "failed",
    }
    assert decode_data(json.loads(json.dumps(encoded))) == snapshot


# ── The prioritiser ───────────────────────────────────────────────────────

SHOWN = [task("t1", None, title="Renew the SSL certificate"), task("t2", None, title="Book the offsite")]


def test_keeps_only_tasks_it_was_shown_once_each_at_most_three() -> None:
    reply = json.dumps(
        {
            "recommendations": [
                {"taskId": "t2", "reason": "  Quick win.  "},
                {"taskId": "someone-elses-task", "reason": "Invented."},
                {"taskId": "t2", "reason": "Again."},
                {"taskId": "t1", "reason": "x" * 400},
                {"taskId": 7, "reason": "Wrong type."},
                "not an object",
            ]
        }
    )
    assert parse_recommendations(f"Sure! {reply} Hope that helps.", SHOWN) == [
        Recommendation("t2", "Book the offsite", "Quick win."),
        Recommendation("t1", "Renew the SSL certificate", "x" * 300),
    ]
    many = [task(f"m{n}", None) for n in range(5)]
    reply = json.dumps({"recommendations": [{"taskId": t.id, "reason": "r"} for t in many]})
    assert len(parse_recommendations(reply, many)) == 3


def test_rejects_a_reply_that_is_not_json() -> None:
    with pytest.raises(PrioritisationError):
        parse_recommendations("I would start with the certificate.", SHOWN)
    with pytest.raises(PrioritisationError):
        parse_recommendations("{not json}", SHOWN)
    assert parse_recommendations('{"something": "else"}', SHOWN) == []


async def test_asks_the_model_with_low_effort_json_mode_and_the_tasks_as_data() -> None:
    sent: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        sent.update(json.loads(request.content))
        content = json.dumps({"recommendations": [{"taskId": "t1", "reason": "Overdue."}]})
        return httpx.Response(200, json={"choices": [{"message": {"content": content}}]})

    client = GroqClient("gsk_test", http=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
    prioritiser = GroqTaskPrioritiser(client, "m")
    assert prioritiser.is_available
    assert await prioritiser.prioritise(SHOWN, NOW) == [
        Recommendation("t1", "Renew the SSL certificate", "Overdue.")
    ]
    assert sent["reasoning_effort"] == "low"
    assert sent["response_format"] == {"type": "json_object"}
    user = sent["messages"][1]["content"]
    assert user.startswith("Now: 2026-12-02T15:00:00.000Z\n\nOpen tasks:\n")
    assert (
        '{"taskId":"t1","title":"Renew the SSL certificate","status":"TODO","priority":"MEDIUM","dueAt":null}'
        in user
    )


def test_without_a_key_recommendations_are_unavailable() -> None:
    assert not GroqTaskPrioritiser(None, "m").is_available


# ── The projection handler ────────────────────────────────────────────────


class RecordingRefresh:
    def __init__(self) -> None:
        self.calls: list[tuple[str, datetime | None]] = []

    async def __call__(self, owner_id: str, not_before: datetime | None = None) -> Any:
        self.calls.append((owner_id, not_before))
        return "fresh"


def job(data: dict[str, Any], enqueued_at_ms: int | None) -> Job:
    return Job("j", "dashboard-projection", "tasks.created", data, 0, 5, enqueued_at_ms)


async def test_the_handler_rebuilds_the_events_owner_no_earlier_than_its_enqueue_time() -> None:
    refresh = RecordingRefresh()
    handler = DashboardProjectionHandler(refresh)  # type: ignore[arg-type]
    stamp = int(NOW.timestamp() * 1000)
    await handler(job({"payload": {"ownerId": "u1"}}, stamp))
    await handler(job({"payload": {"ownerId": "u2"}}, None))
    assert refresh.calls == [("u1", NOW), ("u2", None)]


async def test_the_handler_refuses_a_job_without_an_owner() -> None:
    handler = DashboardProjectionHandler(RecordingRefresh())  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="without an owner"):
        await handler(job({"payload": {}}, 0))
    with pytest.raises(ValueError, match="without an owner"):
        await handler(job({}, 0))
