"""Phase 9 — the dashboard read model and recommendations.

The prioritiser is a double (the real one calls a paid model); the read model,
the projection handler and the outbox routing are real.
"""

from __future__ import annotations

import json
import math
import time
from collections.abc import Iterator, Sequence
from datetime import datetime, timedelta
from typing import Any

import pytest

from synapseos.infra.jobs import Job
from synapseos.infra.outbox_relay import DASHBOARD_PROJECTION, SEARCH_INDEXING
from synapseos.kernel import iso, new_id, utc_now
from synapseos.modules.dashboard.application.ports import TaskPrioritiser
from synapseos.modules.dashboard.domain import ProjectedTask, Recommendation
from synapseos.modules.dashboard.infrastructure.wiring import build_dashboard
from tests.harness import API, Account, Harness, Org, org


class CountingPrioritiser(TaskPrioritiser):
    def __init__(self) -> None:
        self.available = True
        self.calls = 0

    @property
    def is_available(self) -> bool:
        return self.available

    async def prioritise(self, tasks: Sequence[ProjectedTask], now: datetime) -> list[Recommendation]:
        self.calls += 1
        return [Recommendation(task.id, task.title, f"Because {task.title}") for task in tasks[:2]]


@pytest.fixture
def prioritiser(harness: Harness) -> Iterator[CountingPrioritiser]:
    """The shared container's dashboard, rebuilt around the double for one
    test and put back afterwards."""
    container = harness.container
    original = container.dashboard
    double = CountingPrioritiser()
    container.dashboard = build_dashboard(
        settings=container.settings,
        db=container.engine,
        queues=container.queues,
        clock=container.clock,
        groq=None,
        prioritiser=double,
    )
    yield double
    container.dashboard = original


@pytest.fixture
async def people(harness: Harness, prioritiser: CountingPrioritiser) -> Org:
    return await org(harness, "dash-")


async def project(harness: Harness, owner_id: str, enqueued_at: datetime | None = None) -> None:
    """What the projection worker does for an event about this user."""
    at = enqueued_at or utc_now()
    await harness.container.dashboard.projector(
        Job(
            "j",
            DASHBOARD_PROJECTION,
            "tasks.changed",
            {"payload": {"ownerId": owner_id}},
            0,
            5,
            int(at.timestamp() * 1000),
        )
    )


async def dashboard(harness: Harness, who: Account, **params: str) -> Any:
    response = await harness.http.get(f"{API}/dashboard", token=who.token, params=params or None)
    assert response.status_code == 200, response.text
    return response.json()


async def recommendations(harness: Harness, who: Account) -> Any:
    response = await harness.http.get(f"{API}/dashboard/recommendations", token=who.token)
    assert response.status_code == 200, response.text
    return response.json()


async def insert_task(harness: Harness, owner_id: str, title: str, **columns: Any) -> None:
    await harness.query(
        "INSERT INTO tasks (id, owner_id, title, status, priority, due_at, completed_at, updated_at) VALUES "
        "(:id, :owner, :title, CAST(:status AS task_status), CAST(:priority AS task_priority), :due, :done, now())",
        id=new_id(),
        owner=owner_id,
        title=title,
        status=columns.get("status", "TODO"),
        priority=columns.get("priority", "MEDIUM"),
        due=columns.get("due_at"),
        done=columns.get("completed_at"),
    )


async def insert_meeting(
    harness: Harness, owner_id: str, title: str, key: str, status: str, **columns: Any
) -> str:
    meeting_id = new_id()
    await harness.query(
        "INSERT INTO meetings (id, owner_id, title, filename, mime_type, size_bytes, storage_key, status, "
        "recorded_at, updated_at) VALUES (:id, :owner, :title, 'sync.mp3', 'audio/mpeg', 1000, :key, "
        "CAST(:status AS meeting_status), :recorded, now())",
        id=meeting_id,
        owner=owner_id,
        title=title,
        key=key,
        status=status,
        recorded=columns.get("recorded_at"),
    )
    return meeting_id


async def insert_action_item(
    harness: Harness, owner_id: str, meeting_id: str, position: int, status: str = "PROPOSED"
) -> None:
    await harness.query(
        "INSERT INTO action_items (id, meeting_id, owner_id, position, description, status) VALUES "
        "(:id, :meeting, :owner, :position, 'Follow up', CAST(:status AS action_item_status))",
        id=new_id(),
        meeting=meeting_id,
        owner=owner_id,
        position=position,
        status=status,
    )


async def insert_document(harness: Harness, owner_id: str, filename: str, key: str, status: str) -> None:
    await harness.query(
        "INSERT INTO documents (id, owner_id, filename, mime_type, size_bytes, storage_key, status, updated_at) "
        "VALUES (:id, :owner, :filename, 'application/pdf', 10, :key, CAST(:status AS document_status), now())",
        id=new_id(),
        owner=owner_id,
        filename=filename,
        key=key,
        status=status,
    )


async def seed(harness: Harness, owner_id: str) -> str:
    now = utc_now()
    day = timedelta(days=1)
    await insert_task(harness, owner_id, "Renew the SSL certificate", priority="URGENT", due_at=now - day)
    await insert_task(
        harness,
        owner_id,
        "Draft the rollback runbook",
        priority="HIGH",
        due_at=now + 3 * day,
        status="IN_PROGRESS",
    )
    await insert_task(harness, owner_id, "Book the offsite", priority="LOW", due_at=now + 20 * day)
    await insert_task(harness, owner_id, "Tidy the wiki", priority="LOW")
    await insert_task(
        harness, owner_id, "Send the quarterly report", status="DONE", completed_at=now - 2 * day
    )

    meeting_id = await insert_meeting(
        harness, owner_id, "Weekly billing sync", f"meetings/{owner_id}/sync", "READY", recorded_at=now - day
    )
    await insert_action_item(harness, owner_id, meeting_id, 0)
    await insert_action_item(harness, owner_id, meeting_id, 1, "DISCARDED")
    await insert_meeting(harness, owner_id, "Planning", f"meetings/{owner_id}/plan", "TRANSCRIBING")

    await insert_document(harness, owner_id, "handover.md", f"documents/{owner_id}/a", "READY")
    await insert_document(harness, owner_id, "scan.pdf", f"documents/{owner_id}/b", "FAILED_EXTRACTION")
    await insert_document(harness, owner_id, "draft.docx", f"documents/{owner_id}/c", "AWAITING_UPLOAD")
    return meeting_id


async def snapshot_row(harness: Harness, owner_id: str) -> dict[str, Any]:
    (row,) = await harness.query("SELECT * FROM dashboard_snapshots WHERE owner_id = :id", id=owner_id)
    return row


# ── The read model ────────────────────────────────────────────────────────


async def test_builds_the_read_model_on_first_visit_and_shows_the_whole_workspace(
    harness: Harness, people: Org
) -> None:
    meeting_id = await seed(harness, people.employee.user_id)

    body = await dashboard(harness, people.employee)
    assert body["tasks"] == {
        "open": 4,
        "inProgress": 1,
        "overdue": 1,
        "dueToday": 0,
        "dueThisWeek": 1,
        "completedThisWeek": 1,
    }
    # Overdue first, then soonest due; undated last.
    assert [(task["title"], task["overdue"]) for task in body["upcomingTasks"]] == [
        ("Renew the SSL certificate", True),
        ("Draft the rollback runbook", False),
        ("Book the offsite", False),
        ("Tidy the wiki", False),
    ]
    first, second = body["recentMeetings"]
    assert (first["id"], first["title"], first["undecidedActionItems"]) == (
        meeting_id,
        "Weekly billing sync",
        1,
    )
    assert (second["title"], second["status"]) == ("Planning", "TRANSCRIBING")
    # A reservation with nothing uploaded yet is not a document.
    assert sorted(document["filename"] for document in body["recentDocuments"]) == ["handover.md", "scan.pdf"]
    assert body["undecidedActionItems"] == 1
    assert body["processing"] == {"documents": 0, "meetings": 1}
    assert body["failed"] == {"documents": 1, "meetings": 0}
    assert (await harness.query("SELECT count(*) AS n FROM dashboard_snapshots"))[0]["n"] == 1


async def test_stays_current_through_events_and_collapses_a_burst_into_one_rebuild(
    harness: Harness, people: Org
) -> None:
    employee = people.employee
    assert (await dashboard(harness, employee))["tasks"]["open"] == 0

    # A task created through the normal API records `tasks.created`...
    created = await harness.http.post(
        f"{API}/tasks", token=employee.token, json={"title": "Write the postmortem", "priority": "HIGH"}
    )
    assert created.status_code == 201
    assert (await dashboard(harness, employee))["tasks"]["open"] == 0  # not yet projected

    # ...which the relay routes to BOTH the search index and the dashboard.
    await harness.container.relay.drain()
    queues = harness.container.queues
    assert (await queues.depth(DASHBOARD_PROJECTION)).waiting == 1
    assert (await queues.depth(SEARCH_INDEXING)).waiting == 1

    # The real worker, on the real queued job.
    assert await harness.container.dashboard.worker.run_until_idle() == 1
    after = await dashboard(harness, employee)
    assert after["tasks"]["open"] == 1
    assert after["upcomingTasks"][0]["title"] == "Write the postmortem"

    # An event enqueued BEFORE the last rebuild is already reflected: skipped.
    refreshed_at = (await snapshot_row(harness, employee.user_id))["refreshed_at"]
    await project(harness, employee.user_id, refreshed_at - timedelta(seconds=1))
    assert (await snapshot_row(harness, employee.user_id))["refreshed_at"] == refreshed_at


async def test_works_out_overdue_at_read_time_so_it_is_right_after_midnight_with_no_event(
    harness: Harness, people: Org
) -> None:
    owner = people.employee.user_id
    await insert_task(harness, owner, "Due in two hours", due_at=utc_now() + timedelta(hours=2))
    await project(harness, owner)
    # Age the stored due date as if time had passed since the projection ran.
    data = (await snapshot_row(harness, owner))["data"]
    data["openTasks"][0]["dueAt"] = iso(utc_now() - timedelta(hours=1))
    await harness.query(
        "UPDATE dashboard_snapshots SET data = CAST(:data AS jsonb) WHERE owner_id = :id",
        data=json.dumps(data),
        id=owner,
    )

    body = await dashboard(harness, people.employee)
    assert body["tasks"]["overdue"] == 1
    assert body["upcomingTasks"][0]["overdue"] is True


# ── Recommendations ───────────────────────────────────────────────────────


async def test_computes_once_per_task_set_serves_from_cache_and_recomputes_after_a_change(
    harness: Harness, people: Org, prioritiser: CountingPrioritiser
) -> None:
    employee = people.employee
    await seed(harness, employee.user_id)

    first = await recommendations(harness, employee)
    assert (first["status"], first["cached"]) == ("ready", False)
    assert len(first["items"]) == 2
    assert first["items"][0]["title"] == "Renew the SSL certificate"
    assert isinstance(first["items"][0]["reason"], str)
    assert first["generatedAt"] is not None

    # Page views do not recompute.
    for _ in range(3):
        assert (await recommendations(harness, employee))["cached"] is True
    assert prioritiser.calls == 1

    # A change to the task set does — on the next look, once.
    created = await harness.http.post(
        f"{API}/tasks", token=employee.token, json={"title": "Brand new urgent thing", "priority": "URGENT"}
    )
    assert created.status_code == 201
    await project(harness, employee.user_id)
    assert (await recommendations(harness, employee))["cached"] is False
    assert (await recommendations(harness, employee))["cached"] is True
    assert prioritiser.calls == 2


async def test_says_empty_with_no_open_tasks_and_unavailable_without_a_model_never_an_error(
    harness: Harness, people: Org, prioritiser: CountingPrioritiser
) -> None:
    employee = people.employee
    assert await recommendations(harness, employee) == {
        "status": "empty",
        "items": [],
        "generatedAt": None,
        "cached": False,
    }
    await seed(harness, employee.user_id)
    prioritiser.available = False
    assert (await recommendations(harness, employee))["status"] == "unavailable"
    # The dashboard itself does not depend on the model at all.
    await dashboard(harness, employee)


async def test_a_failing_model_is_unavailable_not_an_error(
    harness: Harness, people: Org, prioritiser: CountingPrioritiser, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def broken(tasks: Sequence[ProjectedTask], now: datetime) -> list[Recommendation]:
        raise RuntimeError("model down")

    monkeypatch.setattr(prioritiser, "prioritise", broken)
    await seed(harness, people.employee.user_id)
    assert (await recommendations(harness, people.employee))["status"] == "unavailable"


# ── Isolation ─────────────────────────────────────────────────────────────


async def test_never_shows_a_colleagues_workspace(harness: Harness, people: Org) -> None:
    await seed(harness, people.employee.user_id)
    body = await dashboard(harness, people.colleague)
    assert body["tasks"]["open"] == 0
    assert body["recentMeetings"] == []
    assert body["recentDocuments"] == []


async def test_lets_hr_see_an_employee_dashboard_with_audited_elevated_access_and_refuses_an_admin(
    harness: Harness, people: Org
) -> None:
    await seed(harness, people.employee.user_id)
    elevated = await dashboard(
        harness, people.hr, subjectUserId=people.employee.user_id, justification="Review"
    )
    assert elevated["tasks"]["open"] == 4
    audits = await harness.query(
        "SELECT count(*) AS n FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    )
    assert audits[0]["n"] == 1

    refused = await harness.http.get(
        f"{API}/dashboard", token=people.admin.token, params={"subjectUserId": people.employee.user_id}
    )
    assert refused.status_code == 404


async def test_requires_authentication(harness: Harness) -> None:
    assert (await harness.http.get(f"{API}/dashboard")).status_code == 401
    assert (await harness.http.get(f"{API}/dashboard/recommendations")).status_code == 401


# ── Phase 9 exit criterion ────────────────────────────────────────────────


async def test_renders_under_300_ms_at_p95_with_a_realistic_workspace(harness: Harness, people: Org) -> None:
    owner = people.employee.user_id
    await harness.query(
        "INSERT INTO tasks (id, owner_id, title, status, priority, due_at, completed_at, updated_at) "
        "SELECT gen_random_uuid(), :owner, 'Task ' || n, "
        "CASE WHEN n % 3 = 0 THEN 'DONE'::task_status ELSE 'TODO'::task_status END, "
        "(ARRAY['LOW','MEDIUM','HIGH','URGENT'])[n % 4 + 1]::task_priority, "
        "CASE WHEN n % 5 = 0 THEN NULL ELSE now() + ((n % 60) - 20) * interval '1 day' END, "
        "CASE WHEN n % 3 = 0 THEN now() - (n % 20) * interval '1 day' END, now() "
        "FROM generate_series(0, 1999) AS n",
        owner=owner,
    )
    await harness.query(
        "INSERT INTO documents (id, owner_id, filename, mime_type, size_bytes, storage_key, status, updated_at) "
        "SELECT gen_random_uuid(), :owner, 'doc-' || n || '.pdf', 'application/pdf', 1000, "
        ":prefix || n, 'READY', now() FROM generate_series(0, 299) AS n",
        owner=owner,
        prefix=f"documents/{owner}/perf-",
    )
    await harness.query(
        "WITH created AS (INSERT INTO meetings (id, owner_id, title, filename, mime_type, size_bytes, storage_key, "
        "status, updated_at) SELECT gen_random_uuid(), :owner, 'Meeting ' || n, 'm.mp3', 'audio/mpeg', 1000, "
        ":prefix || n, 'READY', now() FROM generate_series(0, 99) AS n RETURNING id) "
        "INSERT INTO action_items (id, meeting_id, owner_id, position, description, status) "
        "SELECT gen_random_uuid(), id, :owner, 0, 'Follow up', 'PROPOSED' FROM created",
        owner=owner,
        prefix=f"meetings/{owner}/perf-",
    )
    await project(harness, owner)

    timings: list[float] = []
    for _ in range(50):
        started = time.perf_counter()
        response = await harness.http.get(f"{API}/dashboard", token=people.employee.token)
        timings.append((time.perf_counter() - started) * 1000)
        assert response.status_code == 200
    timings.sort()
    p95 = timings[math.ceil(len(timings) * 0.95) - 1]
    print(f"GET /dashboard over 50 requests: p50 {timings[24]:.1f} ms, p95 {p95:.1f} ms")
    assert p95 < 300
    assert (await dashboard(harness, people.employee))["tasks"][
        "open"
    ] == 1333  # 2,000 less the 667 done (every third)
