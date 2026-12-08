"""Tools, agents, and the loop that runs them.

Hand-rolled rather than a framework (§3.6) — it is short, and owning it is
what lets every rule below live in one place:

 - Arguments are parsed and validated against the tool's strict schema before
   `run` sees them; failures go back to the model as error results it can
   correct, never as exceptions.
 - A domain error (not found, validation) is an error result too. Anything
   else is logged and reported to the model as a generic failure, so an
   internal message never leaks into an answer.
 - Tool calls in one model turn run concurrently and their results return
   together, in call order (§3.1).
 - Every tool call is logged with its arguments, so a bad answer can be traced
   to exactly what the agent asked for.
"""

from __future__ import annotations

import asyncio
import json
import math
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, Final, Literal, get_args

import structlog
from pydantic import BaseModel, ConfigDict
from pydantic import ValidationError as SchemaError

from synapseos.kernel import DomainError, ServiceUnavailableError, new_id
from synapseos.modules.assistant.application.ports import (
    ZERO_USAGE,
    ChatMessage,
    ChatModel,
    ChatModelError,
    Citation,
    Effort,
    PendingActionDraft,
    ProposedAction,
    TokenUsage,
    ToolCall,
    ToolSpec,
)

AgentName = Literal["task", "meeting", "document", "search"]
AGENT_NAMES: Final[tuple[AgentName, ...]] = get_args(AgentName)

# Model round trips per run. A sub-agent that needs more is looping.
MAX_ITERATIONS: Final = 6
# Tool results are bounded before they go back to the model. Tools paginate
# their own output; this is the backstop for one oversized result.
MAX_TOOL_RESULT_CHARACTERS: Final = 16_000
# Citations kept per run; past this an answer is not citing, it is listing.
MAX_CITATIONS: Final = 20

logger = structlog.get_logger("assistant")


class ToolInput(BaseModel):
    """Every tool's arguments. Strict: an argument the schema does not declare
    — an injected `owner_id`, say — is a validation error rather than
    something silently ignored, and "5" is not an integer."""

    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)


class ToolContext:
    """What a tool's `run` can do besides return data.

    Write tools never mutate (§3.1). They call `propose`, which records a
    pending action for the user to confirm and returns its id — the only way
    an agent's decision to change something can reach the domain is a person
    pressing "confirm"."""

    def __init__(
        self, propose: Callable[[PendingActionDraft], str], cite: Callable[[Citation], None]
    ) -> None:
        self.propose = propose
        self.cite = cite


@dataclass(frozen=True, slots=True)
class Tool:
    """One tool, closed over an authorized scope by the factory that built it.
    `input` validates the arguments; `parameters` is the JSON Schema the model
    is shown."""

    name: str
    description: str
    parameters: dict[str, Any]
    input: type[ToolInput]
    run: Callable[[Any, ToolContext], Awaitable[Any]]


@dataclass(frozen=True, slots=True)
class Agent:
    """A fully built agent. Produced only by factories that require a
    `WorkspaceScope` — there is no other way to get one (§3.1 property 4)."""

    name: AgentName | Literal["orchestrator"]
    # Byte-stable: no dates, ids or names, so the prefix stays cacheable (§3.4).
    system_prompt: str
    effort: Effort
    tools: tuple[Tool, ...]


def tool_specs(tools: Sequence[Tool]) -> list[ToolSpec]:
    return [ToolSpec(tool.name, tool.description, tool.parameters) for tool in tools]


@dataclass(frozen=True, slots=True)
class ToolCallRecord:
    name: str
    arguments: Any
    ok: bool
    error: str | None = None


@dataclass(frozen=True, slots=True)
class AgentRunResult:
    agent: str
    # False when the run ended in a refusal, a model error, or the iteration cap.
    ok: bool
    answer: str
    tool_calls: list[ToolCallRecord] = field(default_factory=list)
    pending_actions: list[ProposedAction] = field(default_factory=list)
    citations: list[Citation] = field(default_factory=list)
    usage: TokenUsage = ZERO_USAGE
    iterations: int = 0
    duration_ms: int = 0


def _speaker(agent: Agent) -> str:
    """How a failure is attributed in text a person may read."""
    return "The assistant" if agent.name == "orchestrator" else f"The {agent.name} specialist"


def to_json(value: Any) -> str:
    """As JSON.stringify writes it: compact, non-ASCII kept."""
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _issues(error: SchemaError) -> str:
    return "; ".join(
        f"{'.'.join(str(part) for part in issue['loc']) or '(root)'}: {issue['msg']}"
        for issue in error.errors()
    )


@dataclass
class _Run:
    pending_actions: list[ProposedAction] = field(default_factory=list)
    citations: dict[str, Citation] = field(default_factory=dict)


class AgentRunner:
    """The agent loop: request → run the tool calls → feed back results →
    repeat until the model answers in prose."""

    def __init__(self, model: ChatModel, ids: Callable[[], str] = new_id) -> None:
        self._model = model
        self._ids = ids

    @property
    def is_available(self) -> bool:
        return self._model.is_available

    async def run(
        self,
        agent: Agent,
        query: str,
        *,
        context: str | None = None,
        correlation_id: str | None = None,
        # Earlier turns of a conversation (orchestrator only; sub-agents are stateless).
        history: Sequence[ChatMessage] = (),
        # Tool calls honoured in one model turn; extras get an error result (§3.1 fan-out cap).
        max_tool_calls_per_turn: int | None = None,
    ) -> AgentRunResult:
        if not self._model.is_available:
            raise ServiceUnavailableError(
                "The assistant is not configured on this deployment", "assistant.not_configured"
            )

        started = time.monotonic()
        state = _Run()
        records: list[ToolCallRecord] = []
        usage = ZERO_USAGE
        # Per-request context (today's date) goes in the MESSAGE, never the
        # system prompt, which must stay byte-identical to be cacheable (§3.4).
        messages: list[ChatMessage] = [
            ChatMessage("system", agent.system_prompt),
            *history,
            ChatMessage("user", query if context is None else f"{context}\n\n{query}"),
        ]
        specs = tool_specs(agent.tools)

        def finish(ok: bool, answer: str, iterations: int) -> AgentRunResult:
            return AgentRunResult(
                agent=agent.name,
                ok=ok,
                answer=answer,
                tool_calls=records,
                pending_actions=state.pending_actions,
                citations=list(state.citations.values()),
                usage=usage,
                iterations=iterations,
                duration_ms=math.floor((time.monotonic() - started) * 1000),
            )

        for iteration in range(1, MAX_ITERATIONS + 1):
            try:
                completion = await self._model.complete(messages=messages, tools=specs, effort=agent.effort)
            except ChatModelError as error:
                logger.warning("model_call_failed", agent=agent.name, kind=error.kind)
                return finish(
                    False, f"{_speaker(agent)} is unavailable right now: {error.message}.", iteration
                )
            usage = usage + completion.usage

            if completion.finish_reason == "refused":
                return finish(False, f"{_speaker(agent)} declined to answer this request.", iteration)

            if not completion.tool_calls:
                answer = (completion.content or "").strip()
                if not answer:
                    return finish(False, f"{_speaker(agent)} returned no answer.", iteration)
                return finish(True, answer, iteration)

            messages.append(ChatMessage("assistant", completion.content, tool_calls=completion.tool_calls))
            limit = max_tool_calls_per_turn

            async def over_limit(call: ToolCall, cap: int) -> tuple[ToolCallRecord, str]:
                return (
                    ToolCallRecord(call.name, call.arguments, ok=False, error="over the per-turn limit"),
                    to_json({"error": f"Only {cap} tool calls are allowed per step; this one was not run."}),
                )

            results = await asyncio.gather(
                *(
                    self._execute(agent, call, state, correlation_id)
                    if limit is None or index < limit
                    else over_limit(call, limit)
                    for index, call in enumerate(completion.tool_calls)
                )
            )
            for call, (record, content) in zip(completion.tool_calls, results, strict=True):
                records.append(record)
                messages.append(ChatMessage("tool", content, tool_call_id=call.id))

        return finish(
            False,
            f"{_speaker(agent)} could not finish within {MAX_ITERATIONS} steps. Try a narrower question.",
            MAX_ITERATIONS,
        )

    async def _execute(
        self, agent: Agent, call: ToolCall, state: _Run, correlation_id: str | None
    ) -> tuple[ToolCallRecord, str]:
        def fail(args: Any, error: str) -> tuple[ToolCallRecord, str]:
            return ToolCallRecord(call.name, args, ok=False, error=error), to_json({"error": error})

        tool = next((candidate for candidate in agent.tools if candidate.name == call.name), None)
        if tool is None:
            # A tool from another agent, or invented. The list it was given is
            # the whole of what it can do.
            return fail(call.arguments, f'Unknown tool "{call.name}". Use only the tools you were given.')

        try:
            raw = {} if not call.arguments.strip() else json.loads(call.arguments)
        except ValueError:
            return fail(call.arguments, "Arguments were not valid JSON.")

        try:
            parsed = tool.input.model_validate(raw)
        except SchemaError as error:
            issues = _issues(error)
            logger.warning(
                "rejected_tool_arguments",
                agent=agent.name,
                tool=call.name,
                args=raw,
                issues=issues,
                correlation_id=correlation_id,
            )
            return fail(raw, f"Invalid arguments — {issues}")

        args = parsed.model_dump()
        logger.info(
            "agent_tool_call", agent=agent.name, tool=call.name, args=args, correlation_id=correlation_id
        )

        def propose(draft: PendingActionDraft) -> str:
            action = ProposedAction(self._ids(), draft.kind, draft.summary, draft.args)
            state.pending_actions.append(action)
            return action.id

        def cite(reference: Citation) -> None:
            if len(state.citations) < MAX_CITATIONS:
                state.citations[f"{reference.type}:{reference.id}"] = reference

        try:
            output = await tool.run(parsed, ToolContext(propose, cite))
        except DomainError as error:
            return fail(args, error.message)
        except Exception:
            logger.exception("tool_failed", agent=agent.name, tool=call.name, correlation_id=correlation_id)
            return fail(args, "The tool failed unexpectedly.")

        content = to_json(output)
        if len(content) > MAX_TOOL_RESULT_CHARACTERS:
            content = f"{content[:MAX_TOOL_RESULT_CHARACTERS]}… [truncated; request a smaller page]"
        return ToolCallRecord(call.name, args, ok=True), content
