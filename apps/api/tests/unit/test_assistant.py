from __future__ import annotations

import inspect
import json
import re
from typing import Any

import httpx
import pytest
from pydantic import ValidationError as SchemaError

from synapseos.infra.groq import GroqClient
from synapseos.kernel import NotFoundError, ServiceUnavailableError, UserId, WorkspaceScope
from synapseos.modules.assistant.application.agents import (
    build_document_agent,
    build_meeting_agent,
    build_search_agent,
    build_task_agent,
    request_context,
)
from synapseos.modules.assistant.application.orchestrator import DelegationOutcome, build_orchestrator
from synapseos.modules.assistant.application.ports import (
    ChatCompletion,
    ChatMessage,
    PendingActionDraft,
    ProposedAction,
    TokenUsage,
    ToolSpec,
)
from synapseos.modules.assistant.application.runtime import (
    Agent,
    AgentRunner,
    Tool,
    ToolContext,
    ToolInput,
)
from synapseos.modules.assistant.infrastructure.groq_chat_model import GroqChatModel
from tests.scripted_model import ScriptedChatModel, ScriptedTurn, answer, call_tools, tool_results

SUBJECT = UserId("44444444-4444-4444-8444-444444444444")
UNUSED: Any = object()  # deps the structural tests never call


def all_agents() -> list[Agent]:
    scope: Any = object()
    return [
        build_task_agent(scope, UNUSED, UNUSED),
        build_meeting_agent(scope, UNUSED, UNUSED),
        build_document_agent(scope, UNUSED),
        build_search_agent(scope, UNUSED),
    ]


# ── Agent tool boundaries (§3.1, Phase 7 exit criterion 4) ────────────────


def test_gives_each_agent_exactly_its_own_domain_tools() -> None:
    # Asserted structurally: adding a stray tool to any agent fails here.
    assert {agent.name: [tool.name for tool in agent.tools] for agent in all_agents()} == {
        "task": ["list_tasks", "get_task", "create_task", "update_task_priority", "complete_task"],
        "meeting": [
            "list_recent_meetings",
            "get_meeting_detail",
            "get_meeting_transcript",
            "list_action_items",
        ],
        "document": ["list_documents", "get_document_summary", "get_document"],
        "search": ["search_workspace"],
    }


def test_exposes_no_parameter_that_could_name_another_user_in_any_tool() -> None:
    forbidden = re.compile(r"user|owner|subject|scope|account|employee|person", re.IGNORECASE)
    for agent in all_agents():
        for tool in agent.tools:
            for prop in tool.parameters.get("properties", {}):
                assert not forbidden.search(prop), f"{agent.name}.{tool.name}.{prop}"
            assert tool.parameters["additionalProperties"] is False, f"{agent.name}.{tool.name}"


def test_rejects_an_undeclared_argument_in_every_tool_rather_than_ignoring_it() -> None:
    for agent in all_agents():
        for tool in agent.tools:
            with pytest.raises(SchemaError):
                tool.input.model_validate({"owner_id": SUBJECT})


def test_declared_schemas_and_validators_agree_on_every_property() -> None:
    """What the model is shown and what is accepted are written twice; this
    keeps them from drifting apart."""
    for agent in all_agents():
        for tool in agent.tools:
            assert set(tool.parameters["properties"]) == set(tool.input.model_fields), (
                f"{agent.name}.{tool.name}"
            )
            required = {name for name, field in tool.input.model_fields.items() if field.is_required()}
            assert required == set(tool.parameters.get("required", [])), f"{agent.name}.{tool.name}"


def test_keeps_system_prompts_free_of_per_request_data_so_they_stay_cacheable() -> None:
    for agent in all_agents():
        assert not re.search(r"\d{4}-\d{2}-\d{2}", agent.system_prompt)
        assert SUBJECT not in agent.system_prompt


def test_uses_the_effort_levels_from_section_3_4() -> None:
    assert {agent.name: agent.effort for agent in all_agents()} == {
        "task": "medium",
        "meeting": "high",
        "document": "medium",
        "search": "low",
    }


def test_strict_inputs_refuse_coercion_and_check_ids() -> None:
    task, *_ = all_agents()
    tools = {tool.name: tool for tool in task.tools}
    with pytest.raises(SchemaError):
        tools["list_tasks"].input.model_validate({"limit": "5"})
    with pytest.raises(SchemaError, match="must be a task id from list_tasks"):
        tools["get_task"].input.model_validate({"task_id": "../etc/passwd"})
    with pytest.raises(SchemaError):
        tools["create_task"].input.model_validate({"title": "x", "due_at": "next Friday"})
    created = tools["create_task"].input.model_validate(
        {"title": "  Plan  ", "due_at": "2026-12-11T17:00:00Z"}
    )
    assert created.model_dump()["title"] == "Plan"


def test_request_context_names_the_day() -> None:
    from datetime import UTC, datetime

    assert request_context(datetime(2026, 12, 2, 9, tzinfo=UTC)) == "Today is Wednesday, 2026-12-02 (UTC)."


# ── AgentRunner ───────────────────────────────────────────────────────────


class EchoInput(ToolInput):
    text: str


class NoInput(ToolInput):
    pass


class Sequential:
    def __init__(self) -> None:
        self.next = 0

    def __call__(self) -> str:
        self.next += 1
        return f"00000000-0000-4000-8000-{self.next:012d}"


@pytest.fixture
def model() -> ScriptedChatModel:
    return ScriptedChatModel()


@pytest.fixture
def runner(model: ScriptedChatModel) -> AgentRunner:
    return AgentRunner(model, Sequential())


class Echo:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def agent(self) -> Agent:
        async def echo(args: EchoInput, context: ToolContext) -> Any:
            self.calls.append(args.text)
            if args.text == "missing":
                raise NotFoundError("Task", "tasks.not_found")
            if args.text == "crash":
                raise RuntimeError("connection string postgres://secret")
            return {"echoed": args.text}

        async def propose(args: NoInput, context: ToolContext) -> Any:
            return {
                "pendingActionId": context.propose(
                    PendingActionDraft(
                        "complete_task",
                        'Mark "x" as done',
                        {"taskId": "11111111-1111-4111-8111-111111111111"},
                    )
                )
            }

        schema = {"type": "object", "properties": {"text": {"type": "string"}}, "additionalProperties": False}
        empty = {"type": "object", "properties": {}, "additionalProperties": False}
        return Agent(
            "task",
            "You are a test agent.",
            "low",
            (
                Tool("echo", "Echo", schema, EchoInput, echo),
                Tool("propose", "Propose", empty, NoInput, propose),
            ),
        )


@pytest.fixture
def echo() -> Echo:
    return Echo()


async def test_runs_tool_calls_feeds_results_back_and_returns_the_answer_with_usage(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    def second(turn: ScriptedTurn) -> ChatCompletion:
        assert tool_results(turn) == [{"echoed": "a"}, {"echoed": "b"}]
        return answer("Done.")

    model.script(lambda _: call_tools(("echo", {"text": "a"}), ("echo", {"text": "b"})), second)
    result = await runner.run(echo.agent(), "go", context="Today is Wednesday, 2026-12-02 (UTC).")

    assert (result.ok, result.answer, result.iterations) == (True, "Done.", 2)
    assert result.usage == TokenUsage(200, 40, 0)
    assert model.turns[0].messages[1] == ChatMessage("user", "Today is Wednesday, 2026-12-02 (UTC).\n\ngo")


async def test_refuses_an_injected_argument_before_the_tool_ever_runs(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    def second(turn: ScriptedTurn) -> ChatCompletion:
        assert "Invalid arguments" in tool_results(turn)[0]["error"]
        return answer("I cannot do that.")

    model.script(lambda _: call_tools(("echo", {"text": "a", "owner_id": "someone-else"})), second)
    result = await runner.run(echo.agent(), "go")
    assert echo.calls == []
    assert [(call.name, call.ok) for call in result.tool_calls] == [("echo", False)]


async def test_reports_unknown_tools_bad_json_and_errors_as_results_the_model_can_recover_from(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    def second(turn: ScriptedTurn) -> ChatCompletion:
        results = tool_results(turn)
        assert "Unknown tool" in results[0]["error"]
        assert "not valid JSON" in results[1]["error"]
        assert results[2]["error"] == "Task not found"
        # Internal details never reach the model, or an answer.
        assert results[3]["error"] == "The tool failed unexpectedly."
        assert "postgres://" not in json.dumps(results)
        return answer("Partial answer.")

    model.script(
        lambda _: call_tools(
            ("list_everyone", {}),
            ("echo", "{not json"),
            ("echo", {"text": "missing"}),
            ("echo", {"text": "crash"}),
        ),
        second,
    )
    result = await runner.run(echo.agent(), "go")
    assert result.ok
    assert [call.ok for call in result.tool_calls] == [False, False, False, False]


async def test_collects_proposals_without_performing_them(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    model.script(lambda _: call_tools(("propose", {})), lambda _: answer("Waiting for your confirmation."))
    result = await runner.run(echo.agent(), "finish x")
    assert result.pending_actions == [
        ProposedAction(
            "00000000-0000-4000-8000-000000000001",
            "complete_task",
            'Mark "x" as done',
            {"taskId": "11111111-1111-4111-8111-111111111111"},
        )
    ]


async def test_turns_a_refusal_into_an_unsuccessful_result_rather_than_an_exception(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    model.script(lambda _: ChatCompletion("", (), "refused"))
    result = await runner.run(echo.agent(), "go")
    assert not result.ok
    assert "declined" in result.answer


async def test_stops_a_looping_agent_at_the_step_limit(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    model.script(*[lambda _: call_tools(("echo", {"text": "again"}))] * 6)
    result = await runner.run(echo.agent(), "go")
    assert (result.ok, result.iterations) == (False, 6)
    assert "could not finish" in result.answer


async def test_refuses_to_run_at_all_without_a_model(
    model: ScriptedChatModel, runner: AgentRunner, echo: Echo
) -> None:
    model.available = False
    with pytest.raises(ServiceUnavailableError):
        await runner.run(echo.agent(), "go")


async def test_caps_tool_calls_per_turn(model: ScriptedChatModel, runner: AgentRunner, echo: Echo) -> None:
    def second(turn: ScriptedTurn) -> ChatCompletion:
        assert tool_results(turn)[2] == {
            "error": "Only 2 tool calls are allowed per step; this one was not run."
        }
        return answer("ok")

    model.script(lambda _: call_tools(*[("echo", {"text": str(n)}) for n in range(3)]), second)
    await runner.run(echo.agent(), "go", max_tool_calls_per_turn=2)
    assert echo.calls == ["0", "1"]


# ── Orchestrator boundaries (Phase 8 exit criteria 3 and 4) ───────────────


def test_the_orchestrator_holds_exactly_the_four_delegation_tools_each_taking_only_a_question() -> None:
    async def delegate(agent: str, query: str) -> DelegationOutcome:
        return DelegationOutcome(True, "", [])

    orchestrator = build_orchestrator(delegate)
    assert [tool.name for tool in orchestrator.tools] == [
        "ask_task_agent",
        "ask_meeting_agent",
        "ask_document_agent",
        "ask_search_agent",
    ]
    for tool in orchestrator.tools:
        assert list(tool.parameters["properties"]) == ["query"]
        with pytest.raises(SchemaError):
            tool.input.model_validate({"query": "x", "agent": "payroll"})


def test_workspace_scope_has_no_way_to_turn_one_scope_into_another() -> None:
    # The only class-level constructor is the authorizing one...
    constructors = [
        name
        for name, member in vars(WorkspaceScope).items()
        if isinstance(member, classmethod | staticmethod) and not name.startswith("_")
    ]
    assert constructors == ["authorize"]
    # ...and no public instance method exists, so none can return a scope.
    methods = [
        name
        for name, member in vars(WorkspaceScope).items()
        if inspect.isfunction(member) and not name.startswith("_")
    ]
    assert methods == []


# ── The Groq adapter ──────────────────────────────────────────────────────


def groq_over(handler: Any) -> GroqChatModel:
    return GroqChatModel(
        GroqClient("gsk_test", http=httpx.AsyncClient(transport=httpx.MockTransport(handler))), "m"
    )


async def test_the_groq_adapter_maps_messages_tools_and_the_reply() -> None:
    sent: dict[str, Any] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        sent.update(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "finish_reason": "tool_calls",
                        "message": {
                            "content": None,
                            "tool_calls": [
                                {
                                    "id": "c1",
                                    "type": "function",
                                    "function": {"name": "echo", "arguments": '{"a":1}'},
                                }
                            ],
                        },
                    }
                ],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 3,
                    "prompt_tokens_details": {"cached_tokens": 4},
                },
            },
        )

    completion = await groq_over(handler).complete(
        messages=[
            ChatMessage("system", "s"),
            ChatMessage("user", "u"),
            ChatMessage("tool", "{}", tool_call_id="c0"),
        ],
        tools=[ToolSpec("echo", "Echo", {"type": "object"})],
        effort="high",
    )
    assert sent["reasoning_effort"] == "high"
    assert sent["tool_choice"] == "auto"
    assert sent["messages"][2] == {"role": "tool", "tool_call_id": "c0", "content": "{}"}
    assert sent["tools"][0]["function"]["name"] == "echo"
    assert completion.finish_reason == "tool_calls"
    assert completion.tool_calls[0].arguments == '{"a":1}'
    assert completion.usage == TokenUsage(10, 3, 4)


async def test_the_groq_adapter_retries_a_malformed_tool_call_once_then_maps_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def instant(_: float) -> None:
        return None

    monkeypatch.setattr("synapseos.infra.groq.asyncio.sleep", instant)
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        if len(attempts) == 1:
            return httpx.Response(400, json={"error": {"code": "tool_use_failed"}})
        return httpx.Response(200, json={"choices": [{"finish_reason": "content_filter", "message": {}}]})

    completion = await groq_over(handler).complete(
        messages=[ChatMessage("user", "u")], tools=[], effort="low"
    )
    assert len(attempts) == 2
    assert completion.finish_reason == "refused"

    from synapseos.modules.assistant.application.ports import ChatModelError

    with pytest.raises(ChatModelError) as caught:
        await groq_over(lambda _: httpx.Response(401)).complete(
            messages=[ChatMessage("user", "u")], tools=[], effort="low"
        )
    assert caught.value.kind == "rejected"
