"""Phase 3 exit criteria, ported: "an employee provably cannot read or mutate
another employee's task" — through the real guards, the real WorkspaceScope
and real SQL."""

from __future__ import annotations

from typing import Any

import httpx
import pytest

from tests.harness import API, Account, Harness, Org, org


@pytest.fixture
async def cast(harness: Harness) -> Org:
    return await org(harness, "tasks-")


async def create(
    h: Harness, who: Account, body: dict[str, Any], subject: str | None = None
) -> httpx.Response:
    params = {"subjectUserId": subject} if subject else None
    return await h.http.post(f"{API}/tasks", token=who.token, json=body, params=params)


async def titles(h: Harness, who: Account, params: dict[str, Any] | None = None) -> list[str]:
    response = await h.http.get(f"{API}/tasks", token=who.token, params=params)
    assert response.status_code == 200, response.text
    return [task["title"] for task in response.json()["items"]]


# ── owning your own work ────────────────────────────────────────────────────


async def test_creates_reads_updates_and_deletes(harness: Harness, cast: Org) -> None:
    created = await create(
        harness,
        cast.employee,
        {
            "title": "Draft the Q3 handover",
            "description": "Cover the migration runbook",
            "priority": "HIGH",
            "dueAt": "2026-09-01T12:00:00.000Z",
        },
    )
    assert created.status_code == 201
    body = created.json()
    assert body["ownerId"] == cast.employee.user_id
    assert body["status"] == "TODO"
    assert body["dueAt"] == "2026-09-01T12:00:00.000Z"
    task_id = body["id"]

    fetched = await harness.http.get(f"{API}/tasks/{task_id}", token=cast.employee.token)
    assert fetched.status_code == 200
    assert fetched.json()["title"] == "Draft the Q3 handover"

    updated = await harness.http.patch(
        f"{API}/tasks/{task_id}",
        token=cast.employee.token,
        json={"title": "Draft the Q3 handover note", "priority": "URGENT"},
    )
    assert updated.status_code == 200
    assert updated.json()["title"] == "Draft the Q3 handover note"
    assert updated.json()["priority"] == "URGENT"

    assert (await harness.http.delete(f"{API}/tasks/{task_id}", token=cast.employee.token)).status_code == 204
    assert (await harness.http.get(f"{API}/tasks/{task_id}", token=cast.employee.token)).status_code == 404


async def test_clears_the_due_date_on_null_and_keeps_it_when_omitted(harness: Harness, cast: Org) -> None:
    task_id = (
        await create(harness, cast.employee, {"title": "Dated", "dueAt": "2026-09-01T12:00:00.000Z"})
    ).json()["id"]
    untouched = await harness.http.patch(
        f"{API}/tasks/{task_id}", token=cast.employee.token, json={"title": "Still"}
    )
    assert untouched.json()["dueAt"] == "2026-09-01T12:00:00.000Z"
    cleared = await harness.http.patch(
        f"{API}/tasks/{task_id}", token=cast.employee.token, json={"dueAt": None}
    )
    assert cleared.json()["dueAt"] is None


async def test_walks_the_status_machine_and_refuses_illegal_moves(harness: Harness, cast: Org) -> None:
    task_id = (await create(harness, cast.employee, {"title": "Ship it"})).json()["id"]

    async def set_status(value: str) -> httpx.Response:
        return await harness.http.post(
            f"{API}/tasks/{task_id}/status", token=cast.employee.token, json={"status": value}
        )

    done = await set_status("DONE")
    assert done.status_code == 200
    assert done.json()["completedAt"] is not None
    assert done.json()["isOverdue"] is False

    again = await set_status("DONE")
    assert again.status_code == 409
    assert again.json()["code"] == "tasks.status_unchanged"

    reopened = await set_status("IN_PROGRESS")
    assert reopened.json()["completedAt"] is None

    await set_status("CANCELLED")
    illegal = await set_status("DONE")
    assert illegal.status_code == 409
    assert illegal.json()["code"] == "tasks.invalid_transition"


async def test_writes_domain_events_to_the_outbox_in_the_same_transaction(
    harness: Harness, cast: Org
) -> None:
    task_id = (await create(harness, cast.employee, {"title": "Emits events"})).json()["id"]
    await harness.http.post(
        f"{API}/tasks/{task_id}/status", token=cast.employee.token, json={"status": "DONE"}
    )
    events = await harness.query(
        "SELECT * FROM outbox_events WHERE aggregate_id = :id ORDER BY occurred_at", id=task_id
    )
    assert [event["event_name"] for event in events] == ["tasks.created", "tasks.completed"]
    assert events[0]["aggregate_type"] == "Task"
    assert isinstance(events[0]["correlation_id"], str)
    # The payload consumers read — same shape as the TypeScript implementation wrote.
    assert events[0]["payload"]["taskId"] == task_id
    assert events[0]["payload"]["ownerId"] == cast.employee.user_id
    assert events[0]["payload"]["eventName"] == "tasks.created"

    await harness.http.delete(f"{API}/tasks/{task_id}", token=cast.employee.token)
    deleted = await harness.query("SELECT payload FROM outbox_events WHERE event_name = 'tasks.deleted'")
    assert deleted[0]["payload"] == {"taskId": task_id, "ownerId": cast.employee.user_id}


@pytest.mark.parametrize(
    "body",
    [
        {"title": "   "},
        {"title": ""},
        {"title": "x" * 201},
        {"title": "ok", "dueAt": "next tuesday"},
        {"title": 7},
    ],
)
async def test_rejects_an_invalid_task(harness: Harness, cast: Org, body: dict[str, Any]) -> None:
    assert (await create(harness, cast.employee, body)).status_code == 400


async def test_rejects_unknown_fields_and_malformed_ids(harness: Harness, cast: Org) -> None:
    sneaky = await create(harness, cast.employee, {"title": "Mine", "ownerId": cast.colleague.user_id})
    assert sneaky.status_code == 400
    bad_id = await harness.http.get(f"{API}/tasks/not-a-uuid", token=cast.employee.token)
    assert bad_id.status_code == 400
    assert bad_id.json()["code"] == "request.invalid_task_id"


# ── cross-workspace isolation ───────────────────────────────────────────────


async def test_hides_a_colleagues_task_from_every_read_and_write_path(harness: Harness, cast: Org) -> None:
    task_id = (await create(harness, cast.employee, {"title": "Priya's private task"})).json()["id"]
    who = cast.colleague.token
    assert (await harness.http.get(f"{API}/tasks/{task_id}", token=who)).status_code == 404
    assert (
        await harness.http.patch(f"{API}/tasks/{task_id}", token=who, json={"title": "Hijacked"})
    ).status_code == 404
    assert (
        await harness.http.post(f"{API}/tasks/{task_id}/status", token=who, json={"status": "CANCELLED"})
    ).status_code == 404
    assert (await harness.http.delete(f"{API}/tasks/{task_id}", token=who)).status_code == 404

    row = (await harness.query("SELECT title, status FROM tasks WHERE id = :id", id=task_id))[0]
    assert row == {"title": "Priya's private task", "status": "TODO"}


async def test_keeps_listings_scoped_to_one_workspace(harness: Harness, cast: Org) -> None:
    await create(harness, cast.employee, {"title": "Priya's private task"})
    await create(harness, cast.colleague, {"title": "Sam's task"})
    assert await titles(harness, cast.employee) == ["Priya's private task"]
    assert await titles(harness, cast.colleague) == ["Sam's task"]


async def test_refuses_an_employee_naming_a_colleague_as_subject(harness: Harness, cast: Org) -> None:
    response = await harness.http.get(
        f"{API}/tasks", token=cast.employee.token, params={"subjectUserId": cast.colleague.user_id}
    )
    assert response.status_code == 404


async def test_refuses_an_admin_reading_an_employee_workspace(harness: Harness, cast: Org) -> None:
    response = await harness.http.get(
        f"{API}/tasks", token=cast.admin.token, params={"subjectUserId": cast.employee.user_id}
    )
    assert response.status_code == 404
    assert await harness.query("SELECT 1 FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'") == []


# ── HR elevated access ──────────────────────────────────────────────────────


async def test_hr_reads_an_employees_tasks_with_one_audit_entry_per_read(harness: Harness, cast: Org) -> None:
    await create(harness, cast.employee, {"title": "Visible to HR"})
    params = {"subjectUserId": cast.employee.user_id, "justification": "Reviewing Q3 handover"}
    assert await titles(harness, cast.hr, params) == ["Visible to HR"]
    entries = await harness.query(
        "SELECT actor_user_id, subject_user_id, justification FROM audit_entries "
        "WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    )
    assert entries == [
        {
            "actor_user_id": cast.hr.user_id,
            "subject_user_id": cast.employee.user_id,
            "justification": "Reviewing Q3 handover",
        }
    ]


async def test_hr_creates_into_the_subjects_workspace_not_its_own(harness: Harness, cast: Org) -> None:
    created = await create(
        harness, cast.hr, {"title": "Filed on their behalf"}, subject=cast.employee.user_id
    )
    assert created.status_code == 201
    assert created.json()["ownerId"] == cast.employee.user_id
    assert await titles(harness, cast.hr) == []
    assert await titles(harness, cast.employee) == ["Filed on their behalf"]


# ── filtering, sorting, pagination ──────────────────────────────────────────


@pytest.fixture
async def three(harness: Harness, cast: Org) -> Org:
    await create(harness, cast.employee, {"title": "Alpha", "priority": "LOW"})
    await create(
        harness, cast.employee, {"title": "Bravo", "priority": "URGENT", "dueAt": "2020-01-01T00:00:00.000Z"}
    )
    await create(
        harness, cast.employee, {"title": "Charlie", "priority": "MEDIUM", "description": "100% done_ish"}
    )
    return cast


async def test_filters_by_status(harness: Harness, three: Org) -> None:
    items = (await harness.http.get(f"{API}/tasks", token=three.employee.token)).json()["items"]
    alpha = next(task for task in items if task["title"] == "Alpha")
    await harness.http.post(
        f"{API}/tasks/{alpha['id']}/status", token=three.employee.token, json={"status": "DONE"}
    )
    assert sorted(await titles(harness, three.employee, {"status": "TODO"})) == ["Bravo", "Charlie"]
    assert await titles(harness, three.employee, {"status": ["DONE", "CANCELLED"]}) == ["Alpha"]


async def test_finds_overdue_open_tasks_only(harness: Harness, three: Org) -> None:
    response = await harness.http.get(
        f"{API}/tasks", token=three.employee.token, params={"overdueOnly": "true"}
    )
    items = response.json()["items"]
    assert [task["title"] for task in items] == ["Bravo"]
    assert items[0]["isOverdue"] is True


async def test_sorts_by_priority_most_urgent_first(harness: Harness, three: Org) -> None:
    params = {"sortBy": "priority", "direction": "asc"}
    assert await titles(harness, three.employee, params) == ["Bravo", "Charlie", "Alpha"]


async def test_sorts_undated_tasks_last(harness: Harness, three: Org) -> None:
    for direction in ("asc", "desc"):
        assert (await titles(harness, three.employee, {"sortBy": "dueAt", "direction": direction}))[
            0
        ] == "Bravo"


async def test_matches_keywords_case_insensitively_and_literally(harness: Harness, three: Org) -> None:
    assert await titles(harness, three.employee, {"search": "bra"}) == ["Bravo"]
    # `%` and `_` are literal characters, not wildcards.
    assert await titles(harness, three.employee, {"search": "0% done_"}) == ["Charlie"]
    assert await titles(harness, three.employee, {"search": "%"}) == ["Charlie"]


async def test_paginates_with_a_total_that_ignores_the_window(harness: Harness, three: Org) -> None:
    response = await harness.http.get(
        f"{API}/tasks", token=three.employee.token, params={"limit": "2", "offset": "0"}
    )
    body = response.json()
    assert len(body["items"]) == 2
    assert body["total"] == 3
    assert body["limit"] == 2


@pytest.mark.parametrize("params", [{"limit": "5000"}, {"limit": "0"}, {"offset": "-1"}, {"status": "DOING"}])
async def test_rejects_bad_list_parameters(harness: Harness, three: Org, params: dict[str, str]) -> None:
    assert (
        await harness.http.get(f"{API}/tasks", token=three.employee.token, params=params)
    ).status_code == 400


async def test_summarises_counts_by_status(harness: Harness, three: Org) -> None:
    response = await harness.http.get(f"{API}/tasks/summary", token=three.employee.token)
    assert response.status_code == 200
    assert response.json() == {"TODO": 3, "IN_PROGRESS": 0, "DONE": 0, "CANCELLED": 0}


async def test_requires_authentication(harness: Harness) -> None:
    assert (await harness.http.get(f"{API}/tasks")).status_code == 401
