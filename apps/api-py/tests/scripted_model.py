"""A model that does exactly what a test tells it to.

Each step receives what the real model would have seen — the messages so far
and the tool list — and returns the completion. That is how tests make an agent
issue a hostile tool call on demand, and then inspect precisely what came back
from the tool.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Awaitable, Callable, Iterator, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any

from synapseos.infra.container import Container
from synapseos.modules.assistant.application.ports import (
    AssistantSettings,
    ChatCompletion,
    ChatMessage,
    ChatModel,
    Effort,
    TokenUsage,
    ToolCall,
    ToolSpec,
)
from synapseos.modules.assistant.infrastructure.wiring import AssistantServices, build_assistant

USAGE = TokenUsage(prompt_tokens=100, completion_tokens=20, cached_tokens=0)


@dataclass(frozen=True)
class ScriptedTurn:
    messages: list[ChatMessage]
    tools: Sequence[ToolSpec]
    effort: Effort


Step = Callable[[ScriptedTurn], ChatCompletion | Awaitable[ChatCompletion]]


class ScriptedChatModel(ChatModel):
    def __init__(self) -> None:
        self.available = True
        self.turns: list[ScriptedTurn] = []
        self._steps: list[Step] = []
        self._responder: Step | None = None

    @property
    def is_available(self) -> bool:
        return self.available

    def script(self, *steps: Step) -> None:
        self._steps = list(steps)
        self._responder = None
        self.turns.clear()

    def respond_with(self, responder: Step) -> None:
        """Answer every turn with one function instead of a fixed queue. Needed
        once several agents run concurrently: the order their turns arrive in
        is not deterministic, so the response is chosen by WHO is asking (the
        system prompt) and what they have seen so far."""
        self._responder = responder
        self._steps = []
        self.turns.clear()

    async def complete(
        self,
        *,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        effort: Effort,
        max_tokens: int | None = None,
    ) -> ChatCompletion:
        turn = ScriptedTurn(list(messages), tools, effort)
        self.turns.append(turn)
        if self._responder is not None:
            step = self._responder
        elif self._steps:
            step = self._steps.pop(0)
        else:
            raise AssertionError("ScriptedChatModel: no step left for this turn")
        outcome = step(turn)
        if inspect.isawaitable(outcome):
            return await outcome
        return outcome


def call_tools(*calls: tuple[str, dict[str, Any] | str]) -> ChatCompletion:
    """The model calls these tools, in one turn."""
    return ChatCompletion(
        content=None,
        tool_calls=tuple(
            ToolCall(f"call_{index}_{name}", name, args if isinstance(args, str) else json.dumps(args))
            for index, (name, args) in enumerate(calls)
        ),
        finish_reason="tool_calls",
        usage=USAGE,
    )


def answer(content: str) -> ChatCompletion:
    """The model answers in prose."""
    return ChatCompletion(content=content, tool_calls=(), finish_reason="stop", usage=USAGE)


def tool_results(turn: ScriptedTurn) -> list[Any]:
    """Every tool result the model has been sent so far, parsed, in order."""
    return [json.loads(message.content or "null") for message in turn.messages if message.role == "tool"]


def system_prompt_of(turn: ScriptedTurn) -> str:
    first = turn.messages[0] if turn.messages else None
    return first.content or "" if first is not None and first.role == "system" else ""


def step_of(turn: ScriptedTurn) -> int:
    """1 on an agent's first model turn of this run, 2 after one round of tool calls, and so on."""
    last_user = max(
        (index for index, message in enumerate(turn.messages) if message.role == "user"), default=-1
    )
    return 1 + sum(
        1 for message in turn.messages[last_user + 1 :] if message.role == "assistant" and message.tool_calls
    )


def query_of(turn: ScriptedTurn) -> str:
    """The user message that started this run (for a sub-agent, the delegated query)."""
    users = [message for message in turn.messages if message.role == "user"]
    return users[-1].content or "" if users else ""


@contextmanager
def scripted_assistant(
    container: Container, model: ScriptedChatModel, settings: AssistantSettings
) -> Iterator[AssistantServices]:
    """The shared container's assistant, rebuilt around `model` and `settings`
    for one test and put back afterwards. Everything below the model is real."""
    original = container.assistant
    container.assistant = build_assistant(
        settings=container.settings,
        db=container.engine,
        clock=container.clock,
        groq=None,
        tasks=container.tasks.use_cases,
        meetings=container.meetings.use_cases,
        action_items=container.meetings.action_items,
        documents=container.documents.use_cases,
        search=container.search.search,
        model=model,
        assistant_settings=settings,
    )
    try:
        yield container.assistant
    finally:
        container.assistant = original
