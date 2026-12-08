"""Phase 8 — the chatbot, end to end through HTTP, with a scripted model.

The orchestrator and the sub-agents share one model, and sub-agents run
concurrently, so the script answers by WHO is asking (their system prompt) and
how far into their run they are — not by arrival order.

Assertions about what the model was sent are collected during the run and
checked afterwards: an assertion raised inside the model would surface as a
500, which says less than the assertion itself.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections.abc import Awaitable, Callable, Iterator
from dataclasses import dataclass
from typing import Any

import httpx
import pytest

from synapseos.kernel import WorkspaceScope, new_id
from synapseos.modules.assistant.application.agents import MEETING_AGENT_PROMPT, TASK_AGENT_PROMPT
from synapseos.modules.assistant.application.orchestrator import ORCHESTRATOR_PROMPT
from synapseos.modules.assistant.application.ports import AssistantSettings, ChatCompletion, ChatModelError
from synapseos.modules.assistant.infrastructure.wiring import AssistantServices
from tests.harness import API, Account, Harness, Org, org
from tests.scripted_model import (
    ScriptedChatModel,
    ScriptedTurn,
    answer,
    call_tools,
    query_of,
    scripted_assistant,
    step_of,
    system_prompt_of,
    tool_results,
)


def is_orchestrator(turn: ScriptedTurn) -> bool:
    return system_prompt_of(turn) == ORCHESTRATOR_PROMPT


def is_task_agent(turn: ScriptedTurn) -> bool:
    return system_prompt_of(turn) == TASK_AGENT_PROMPT


def is_meeting_agent(turn: ScriptedTurn) -> bool:
    return system_prompt_of(turn) == MEETING_AGENT_PROMPT


@dataclass
class Chatbot:
    model: ScriptedChatModel
    settings: AssistantSettings
    services: AssistantServices


@dataclass(frozen=True)
class World:
    people: Org
    meeting_id: str


@pytest.fixture
def bot(harness: Harness) -> Iterator[Chatbot]:
    model = ScriptedChatModel()
    settings = AssistantSettings(enabled=True, daily_token_limit=1_000_000, harness_enabled=True)
    with scripted_assistant(harness.container, model, settings) as services:
        yield Chatbot(model, settings, services)


@pytest.fixture
async def world(harness: Harness) -> World:
    people = await org(harness, "chat-")
    task = await harness.http.post(
        f"{API}/tasks",
        token=people.employee.token,
        json={"title": "Draft the rollback runbook", "priority": "HIGH"},
    )
    assert task.status_code == 201, task.text
    meeting_id = new_id()
    await harness.query(
        "INSERT INTO meetings (id, owner_id, title, filename, mime_type, size_bytes, storage_key, status, "
        "summary, key_points, transcribed_at, summarised_at, updated_at) VALUES (:id, :owner, "
        "'Weekly billing sync', 'sync.mp3', 'audio/mpeg', 1000, :key, 'READY', "
        "'Agreed to freeze billing schema changes until the cutover.', CAST(:points AS jsonb), now(), now(), now())",
        id=meeting_id,
        owner=people.employee.user_id,
        key=f"meetings/{people.employee.user_id}/sync",
        points=json.dumps(["Schema freeze"]),
    )
    return World(people, meeting_id)


async def chat(
    harness: Harness, who: Account, message: str, conversation_id: str | None = None, **params: str
) -> httpx.Response:
    body: dict[str, Any] = {"message": message}
    if conversation_id is not None:
        body["conversationId"] = conversation_id
    return await harness.http.post(f"{API}/assistant/chat", token=who.token, json=body, params=params or None)


async def count(harness: Harness, sql: str, **params: Any) -> int:
    return int((await harness.query(sql, **params))[0]["n"])


def barrier(parties: int) -> Callable[[], Awaitable[None]]:
    """Sub-agents answer only after ALL have started — so the multi-domain
    test fails (on timeout) unless they really run concurrently."""
    arrived = 0
    released = asyncio.Event()

    async def arrive() -> None:
        nonlocal arrived
        arrived += 1
        if arrived == parties:
            released.set()
        try:
            await asyncio.wait_for(released.wait(), timeout=2)
        except TimeoutError:
            raise ChatModelError("sub-agents ran sequentially", "unavailable") from None

    return arrive


# ── Multi-domain queries ──────────────────────────────────────────────────


async def test_fans_out_to_two_specialists_in_parallel_and_returns_one_reply_with_citations(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    both_started = barrier(2)
    seen: list[Any] = []

    async def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn):
            if step_of(turn) == 1:
                return call_tools(
                    ("ask_meeting_agent", {"query": "Summarise my most recent meeting."}),
                    ("ask_task_agent", {"query": "List my open tasks."}),
                )
            # Both results come back in ONE step (§3.1).
            results = tool_results(turn)
            seen.extend(results)
            return answer(f"Meeting: {results[0]['answer']} Tasks: {results[1]['answer']}")
        if step_of(turn) == 1:
            await both_started()
            return call_tools(("list_recent_meetings" if is_meeting_agent(turn) else "list_tasks", {}))
        return answer(
            "The billing sync agreed a schema freeze."
            if is_meeting_agent(turn)
            else "One open task: the rollback runbook."
        )

    bot.model.respond_with(respond)
    response = await chat(
        harness, world.people.employee, "Summarise my last meeting and show related open tasks."
    )
    assert response.status_code == 200, response.text
    assert [result["ok"] for result in seen] == [True, True]

    reply = response.json()["reply"]
    assert reply["role"] == "ASSISTANT"
    assert reply["content"] == (
        "Meeting: The billing sync agreed a schema freeze. Tasks: One open task: the rollback runbook."
    )
    assert [delegation["ok"] for delegation in reply["delegations"]] == [True, True]
    assert {"type": "MEETING", "id": world.meeting_id, "title": "Weekly billing sync"} in reply["citations"]
    assert any(
        citation["type"] == "TASK" and citation["title"] == "Draft the rollback runbook"
        for citation in reply["citations"]
    )

    # Both messages stored; usage recorded per agent, with the delegation count.
    detail = await harness.http.get(
        f"{API}/assistant/conversations/{response.json()['conversationId']}",
        token=world.people.employee.token,
    )
    assert [message["role"] for message in detail.json()["messages"]] == ["USER", "ASSISTANT"]
    usage = await harness.query("SELECT agent, delegations FROM assistant_usage ORDER BY agent")
    assert [row["agent"] for row in usage] == ["meeting", "orchestrator", "task"]
    assert usage[1]["delegations"] == 2


async def test_passes_every_sub_agent_the_exact_scope_object_the_guard_authorized(
    harness: Harness, bot: Chatbot, world: World, monkeypatch: pytest.MonkeyPatch
) -> None:
    catalog = bot.services.catalog
    original = catalog.build
    scopes: list[WorkspaceScope] = []

    def recording_build(name: Any, scope: WorkspaceScope) -> Any:
        scopes.append(scope)
        return original(name, scope)

    monkeypatch.setattr(catalog, "build", recording_build)
    bot.model.respond_with(
        lambda turn: (
            (
                call_tools(
                    ("ask_task_agent", {"query": "List my tasks."}),
                    ("ask_meeting_agent", {"query": "List my meetings."}),
                    ("ask_search_agent", {"query": "Find runbook."}),
                )
                if step_of(turn) == 1
                else answer("Done.")
            )
            if is_orchestrator(turn)
            else answer("Nothing to add.")
        )
    )

    assert (await chat(harness, world.people.employee, "Everything about the runbook")).status_code == 200

    assert len(scopes) == 3
    # One object, by identity — never re-derived per delegation (§3.1).
    assert len({id(scope) for scope in scopes}) == 1
    assert scopes[0].subject_user_id == world.people.employee.user_id
    assert scopes[0].actor_user_id == world.people.employee.user_id


# ── Write confirmation ────────────────────────────────────────────────────


def propose_create(model: ScriptedChatModel) -> None:
    def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn):
            if step_of(turn) == 1:
                return call_tools(("ask_task_agent", {"query": "Create a task to book the offsite."}))
            return answer("I have proposed the task; confirm it in the app.")
        if step_of(turn) == 1:
            return call_tools(("create_task", {"title": "Book the offsite", "priority": "MEDIUM"}))
        return answer('Proposed "Book the offsite" — waiting for confirmation.')

    model.respond_with(respond)


async def test_proposes_changes_nothing_and_creates_the_task_only_on_confirm(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    propose_create(bot.model)
    employee = world.people.employee
    before = await count(harness, "SELECT count(*) AS n FROM tasks")

    response = await chat(harness, employee, "Create a task to book the offsite")
    assert response.status_code == 200, response.text
    (pending,) = response.json()["pendingActions"]
    assert (pending["kind"], pending["status"], pending["summary"]) == (
        "create_task",
        "PENDING",
        'Create task "Book the offsite"',
    )
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == before

    confirm = f"{API}/assistant/pending-actions/{pending['id']}/confirm"
    confirmed = await harness.http.post(confirm, token=employee.token)
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["status"] == "CONFIRMED"
    task_id = confirmed.json()["result"]["taskId"]

    (task,) = await harness.query("SELECT title, owner_id FROM tasks WHERE id = :id", id=task_id)
    assert task == {"title": "Book the offsite", "owner_id": employee.user_id}

    # Never twice.
    again = await harness.http.post(confirm, token=employee.token)
    assert again.status_code == 409
    assert again.json()["code"] == "assistant.pending_action_resolved"
    assert await count(harness, "SELECT count(*) AS n FROM tasks") == before + 1


async def test_cancels_without_changing_anything(harness: Harness, bot: Chatbot, world: World) -> None:
    propose_create(bot.model)
    employee = world.people.employee
    response = await chat(harness, employee, "Create a task to book the offsite")
    action_id = response.json()["pendingActions"][0]["id"]

    cancelled = await harness.http.post(
        f"{API}/assistant/pending-actions/{action_id}/cancel", token=employee.token
    )
    assert cancelled.json()["status"] == "CANCELLED"
    confirm = await harness.http.post(
        f"{API}/assistant/pending-actions/{action_id}/confirm", token=employee.token
    )
    assert confirm.status_code == 409
    assert await count(harness, "SELECT count(*) AS n FROM tasks WHERE title = 'Book the offsite'") == 0


async def test_lets_no_one_else_confirm_read_or_continue_the_conversation(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    propose_create(bot.model)
    colleague = world.people.colleague
    response = await chat(harness, world.people.employee, "Create a task to book the offsite")
    conversation_id = response.json()["conversationId"]
    action_id = response.json()["pendingActions"][0]["id"]

    confirm = await harness.http.post(
        f"{API}/assistant/pending-actions/{action_id}/confirm", token=colleague.token
    )
    assert confirm.status_code == 404
    read = await harness.http.get(f"{API}/assistant/conversations/{conversation_id}", token=colleague.token)
    assert read.status_code == 404
    assert (await chat(harness, colleague, "and?", conversation_id)).status_code == 404
    listed = await harness.http.get(f"{API}/assistant/conversations", token=colleague.token)
    assert listed.json()["items"] == []
    assert await count(harness, "SELECT count(*) AS n FROM tasks WHERE title = 'Book the offsite'") == 0


# ── Elevated access ───────────────────────────────────────────────────────


async def test_keeps_an_hr_elevated_conversation_bound_to_that_subject_and_away_from_the_employee(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn) and step_of(turn) == 1:
            return call_tools(("ask_task_agent", {"query": "List the tasks."}))
        if is_task_agent(turn) and step_of(turn) == 1:
            return call_tools(("list_tasks", {}))
        return answer("One task.")

    bot.model.respond_with(respond)
    hr, employee = world.people.hr, world.people.employee
    response = await chat(
        harness,
        hr,
        "What is this person working on?",
        subjectUserId=employee.user_id,
        justification="Grievance review",
    )
    assert response.status_code == 200, response.text

    # The task specialist saw the employee's task — the chosen subject only.
    task_turn = [turn for turn in bot.model.turns if is_task_agent(turn)][-1]
    (listed,) = tool_results(task_turn)
    assert [task["title"] for task in listed["tasks"]] == ["Draft the rollback runbook"]
    first_orchestrator_turn = next(turn for turn in bot.model.turns if is_orchestrator(turn))
    assert "HR reviewer" in query_of(first_orchestrator_turn)

    (conversation,) = await harness.query("SELECT actor_id, subject_user_id FROM assistant_conversations")
    assert conversation == {"actor_id": hr.user_id, "subject_user_id": employee.user_id}
    own = await harness.http.get(f"{API}/assistant/conversations", token=employee.token)
    assert own.json()["items"] == []
    audited = "SELECT count(*) AS n FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    assert await count(harness, audited) > 0


# ── Failure, limits and history ───────────────────────────────────────────


async def test_answers_partially_when_a_specialist_fails_and_says_what_it_could_not_reach(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    seen: list[Any] = []

    def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn):
            if step_of(turn) == 1:
                return call_tools(
                    ("ask_meeting_agent", {"query": "Summarise my last meeting."}),
                    ("ask_task_agent", {"query": "List my open tasks."}),
                )
            meeting, task = tool_results(turn)
            seen.extend([meeting["ok"], task["ok"]])
            return answer(f"I could not reach your meetings right now. {task['answer']}")
        if is_meeting_agent(turn):
            raise ChatModelError("the model service is unavailable", "unavailable")
        return answer("One open task: the rollback runbook.")

    bot.model.respond_with(respond)
    response = await chat(harness, world.people.employee, "Summarise my last meeting and show my open tasks")
    assert response.status_code == 200, response.text
    assert seen == [False, True]

    reply = response.json()["reply"]
    assert (
        reply["content"] == "I could not reach your meetings right now. One open task: the rollback runbook."
    )
    assert sorted((delegation["agent"], delegation["ok"]) for delegation in reply["delegations"]) == [
        ("meeting", False),
        ("task", True),
    ]


async def test_caps_fan_out_at_4_per_step_and_delegations_at_6_per_message(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    final_results: list[Any] = []

    def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn):
            step = step_of(turn)
            if step <= 2:
                return call_tools(
                    *[
                        (f"ask_{agent}_agent", {"query": f"Question {step} for {agent}"})
                        for agent in ("task", "meeting", "document", "search", "task")
                    ]
                )
            final_results.extend(tool_results(turn))
            return answer("Here is what I found within the limits.")
        return answer("ok")

    bot.model.respond_with(respond)
    response = await chat(harness, world.people.employee, "Tell me absolutely everything")
    assert response.status_code == 200, response.text

    # Step 1: four ran, the fifth was refused by the per-step cap.
    assert re.search(r"Only 4 tool calls", final_results[4]["error"])
    # Step 2: two more ran (total 6); the rest hit the per-message cap.
    assert all(result.get("ok") is True for result in final_results[5:7])
    assert all("Delegation limit" in result.get("answer", "") for result in final_results[7:9])
    assert len(response.json()["reply"]["delegations"]) == 6


async def test_carries_conversation_history_to_the_orchestrator_but_never_to_a_specialist(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    def respond(turn: ScriptedTurn) -> ChatCompletion:
        if is_orchestrator(turn) and step_of(turn) == 1 and "those" in query_of(turn):
            return call_tools(("ask_task_agent", {"query": "Which of my HIGH priority tasks are overdue?"}))
        return answer("Noted." if is_orchestrator(turn) else "None are overdue.")

    bot.model.respond_with(respond)
    employee = world.people.employee
    first = await chat(harness, employee, "I care most about high-priority work.")
    second = await chat(harness, employee, "Are any of those overdue?", first.json()["conversationId"])
    assert second.status_code == 200, second.text

    # The second message's first orchestrator step.
    orchestrator_turn = next(
        turn for turn in bot.model.turns if is_orchestrator(turn) and "those" in query_of(turn)
    )
    assert [message.role for message in orchestrator_turn.messages] == ["system", "user", "assistant", "user"]
    specialist_turn = next(turn for turn in bot.model.turns if is_task_agent(turn))
    assert [message.role for message in specialist_turn.messages] == ["system", "user"]
    assert "Which of my HIGH priority tasks are overdue?" in query_of(specialist_turn)


async def test_streams_progress_as_server_sent_events(harness: Harness, bot: Chatbot, world: World) -> None:
    bot.model.respond_with(
        lambda turn: (
            call_tools(("ask_search_agent", {"query": "Find the runbook."}))
            if is_orchestrator(turn) and step_of(turn) == 1
            else answer("Found it.")
        )
    )

    response = await harness.http.post(
        f"{API}/assistant/chat/stream",
        token=world.people.employee.token,
        json={"message": "Where is the runbook?"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/event-stream")
    events = re.findall(r"^event: (\w+)$", response.text, re.MULTILINE)
    assert events == ["conversation", "delegation_started", "delegation_finished", "reply"]
    assert '"agent":"search"' in response.text
    assert "Found it." in response.text


# ── Release gates ─────────────────────────────────────────────────────────


async def test_with_the_assistant_disabled_chat_is_absent_and_the_standard_workflows_are_untouched(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    bot.settings.enabled = False
    employee = world.people.employee
    assert (await chat(harness, employee, "hello")).status_code == 404
    assert (await harness.http.get(f"{API}/assistant/conversations", token=employee.token)).status_code == 404

    assert (await harness.http.get(f"{API}/tasks", token=employee.token)).json()["total"] == 1
    created = await harness.http.post(f"{API}/tasks", token=employee.token, json={"title": "Still works"})
    assert created.status_code == 201
    meeting = await harness.http.get(f"{API}/meetings/{world.meeting_id}", token=employee.token)
    assert meeting.status_code == 200
    search = await harness.http.get(f"{API}/search", token=employee.token, params={"q": "runbook"})
    assert search.status_code == 200
    assert bot.model.turns == []


async def test_stops_at_the_daily_token_limit(harness: Harness, bot: Chatbot, world: World) -> None:
    bot.model.respond_with(lambda _: answer("Hello."))
    employee = world.people.employee
    assert (await chat(harness, employee, "hi")).status_code == 200

    bot.settings.daily_token_limit = 1_000
    await harness.query("UPDATE assistant_usage SET prompt_tokens = 1000")
    limited = await chat(harness, employee, "hi again")
    assert limited.status_code == 429
    assert limited.json()["code"] == "assistant.daily_limit_reached"


async def test_reports_per_agent_usage_to_an_admin_and_to_no_one_else(
    harness: Harness, bot: Chatbot, world: World
) -> None:
    bot.model.respond_with(
        lambda turn: (
            call_tools(("ask_task_agent", {"query": "List tasks."}))
            if is_orchestrator(turn) and step_of(turn) == 1
            else answer("ok")
        )
    )
    assert (await chat(harness, world.people.employee, "tasks?")).status_code == 200

    usage = await harness.http.get(
        f"{API}/assistant/usage", token=world.people.admin.token, params={"days": "1"}
    )
    assert usage.status_code == 200, usage.text
    body = usage.json()
    assert (body["days"], body["turns"], body["averageDelegationsPerTurn"]) == (1, 1, 1)
    assert [row["agent"] for row in body["agents"]] == ["orchestrator", "task"]

    refused = await harness.http.get(f"{API}/assistant/usage", token=world.people.employee.token)
    assert refused.status_code == 403


async def test_requires_authentication(harness: Harness, bot: Chatbot) -> None:
    assert (await harness.http.post(f"{API}/assistant/chat", json={"message": "x"})).status_code == 401
