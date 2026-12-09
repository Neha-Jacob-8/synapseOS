"""Row-level security (migration 0004): the database's own isolation, under
the repositories' owner predicates. Every query here deliberately has NO
owner predicate — what a bug or an injected query would look like — so only
the policies stand between it and other people's rows."""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

import pytest
from fastapi import APIRouter, Request
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.row_security import as_subject, clear_row_access
from synapseos.kernel import UserId
from tests.conftest import INTEGRATION_ENV, make_settings
from tests.harness import API, Harness, Org, org

careless = APIRouter(prefix=f"{API}/careless")


async def _every_title(request: Request) -> list[str]:
    async with container_of(request).engine.connect() as conn:
        return list((await conn.execute(text("SELECT title FROM tasks ORDER BY title"))).scalars())


@careless.get("/scoped")
@route_policy(workspace_scope=True)
async def scoped(request: Request, scope: CurrentScope) -> dict[str, Any]:
    return {"titles": await _every_title(request)}


@careless.get("/unscoped")
@route_policy()
async def unscoped(request: Request) -> dict[str, Any]:
    return {"titles": await _every_title(request)}


@pytest.fixture(scope="module")
async def h() -> AsyncIterator[Harness]:
    harness = await Harness.start(make_settings(**INTEGRATION_ENV), careless)
    yield harness
    await harness.stop()


@pytest.fixture
async def people(h: Harness) -> Org:
    await h.reset()
    cast = await org(h, "rls-")
    for owner, title in (
        (cast.employee, "Employee's task"),
        (cast.colleague, "Colleague's task"),
        (cast.hr, "HR's own task"),
    ):
        await h.query(
            "INSERT INTO tasks (id, owner_id, title, status, priority, created_at, updated_at) "
            "VALUES (gen_random_uuid(), :owner, :title, 'TODO', 'MEDIUM', now(), now())",
            owner=owner.user_id,
            title=title,
        )
    return cast


async def titles(h: Harness, sql: str = "SELECT title FROM tasks ORDER BY title") -> list[str]:
    async with h.container.engine.connect() as conn:
        return list((await conn.execute(text(sql))).scalars())


async def test_the_application_role_is_one_the_policies_bind(h: Harness) -> None:
    (row,) = await h.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user")
    assert row == {"rolsuper": False, "rolbypassrls": False}


async def test_a_request_sees_only_its_subjects_rows_whatever_the_query_says(h: Harness, people: Org) -> None:
    own = await h.http.get(f"{API}/careless/scoped", token=people.employee.token)
    assert own.json()["titles"] == ["Employee's task"]

    # HR with elevated access sees the employee's rows — not its own, not anyone else's.
    elevated = await h.http.get(
        f"{API}/careless/scoped",
        token=people.hr.token,
        params={"subjectUserId": people.employee.user_id, "justification": "RLS check"},
    )
    assert elevated.json()["titles"] == ["Employee's task"]


async def test_a_request_with_no_authorized_scope_sees_no_workspace_rows(h: Harness, people: Org) -> None:
    response = await h.http.get(f"{API}/careless/unscoped", token=people.admin.token)
    assert response.json()["titles"] == []


async def test_outside_any_context_nothing_is_visible_and_the_system_sees_everything(
    h: Harness, people: Org
) -> None:
    clear_row_access()
    assert await titles(h) == []
    assert len(await h.query("SELECT title FROM tasks")) == 3  # the harness acts as the system


async def test_every_workspace_table_is_isolated(h: Harness, people: Org) -> None:
    protected = await h.query(
        "SELECT relname FROM pg_class WHERE relrowsecurity AND relforcerowsecurity ORDER BY relname"
    )
    assert [row["relname"] for row in protected] == [
        "action_items",
        "assistant_conversations",
        "assistant_messages",
        "assistant_pending_actions",
        "dashboard_snapshots",
        "documents",
        "meetings",
        "search_index_entries",
        "tasks",
        "transcript_segments",
    ]


async def test_a_subject_cannot_write_into_another_workspace(h: Harness, people: Org) -> None:
    with as_subject(UserId(people.employee.user_id)):
        with pytest.raises(DBAPIError, match="row-level security"):
            async with h.container.engine.begin() as conn:
                await conn.execute(
                    text(
                        "INSERT INTO tasks (id, owner_id, title, status, priority, created_at, updated_at) "
                        "VALUES (gen_random_uuid(), :owner, 'Planted', 'TODO', 'MEDIUM', now(), now())"
                    ),
                    {"owner": people.colleague.user_id},
                )
        # Nor reach another's rows to change or delete them: zero rows match.
        async with h.container.engine.begin() as conn:
            updated = await conn.execute(
                text("UPDATE tasks SET title = 'Defaced' WHERE title = 'Colleague''s task'")
            )
            deleted = await conn.execute(text("DELETE FROM tasks WHERE title = 'HR''s own task'"))
        assert (updated.rowcount, deleted.rowcount) == (0, 0)
    assert sorted(row["title"] for row in await h.query("SELECT title FROM tasks")) == [
        "Colleague's task",
        "Employee's task",
        "HR's own task",
    ]


async def test_a_pooled_connection_never_carries_the_last_subject(h: Harness, people: Org) -> None:
    with as_subject(UserId(people.employee.user_id)):
        assert await titles(h) == ["Employee's task"]
    clear_row_access()
    # The same pool, very likely the same connection: stamped afresh on checkout.
    assert await titles(h) == []
