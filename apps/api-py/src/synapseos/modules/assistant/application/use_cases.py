"""One user message → one assistant reply (§3.1, Phase 8), and everything
around it: conversations, confirming proposed changes, usage, and the
single-agent harness.

SCOPE PROPAGATION. `scope` is the object the guard authorized. It is passed,
unchanged, into every `catalog.build(agent, scope)` a turn makes — the
orchestrator itself never holds it. Nothing here derives, widens or swaps a
scope; the chat suite asserts every sub-agent received this exact instance.
"""

from __future__ import annotations

import asyncio
import math
import re
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Final, Literal

import structlog

from synapseos.kernel import (
    Clock,
    ConflictError,
    DomainError,
    NotFoundError,
    RateLimitedError,
    TaskId,
    WorkspaceScope,
)
from synapseos.modules.assistant.application.agents import AgentCatalog, request_context
from synapseos.modules.assistant.application.orchestrator import DelegationOutcome, build_orchestrator
from synapseos.modules.assistant.application.ports import (
    AssistantRepository,
    AssistantSettings,
    ChatMessage,
    Citation,
    Conversation,
    Delegation,
    ProposedAction,
    StoredMessage,
    StoredPendingAction,
    UsageRow,
    UsageSummary,
)
from synapseos.modules.assistant.application.runtime import AgentName, AgentRunner, AgentRunResult
from synapseos.modules.tasks import TaskUseCases

# §3.1 guardrails.
MAX_DELEGATIONS_PER_STEP: Final = 4
MAX_DELEGATIONS_PER_TURN: Final = 6
DELEGATION_TIMEOUT_SECONDS: Final = 30.0

# How much conversation the orchestrator re-reads each turn.
HISTORY_MESSAGES: Final = 20
HISTORY_CHARACTERS: Final = 24_000
# Citations shown under one reply.
MAX_REPLY_CITATIONS: Final = 10

logger = structlog.get_logger("assistant")


def _disabled() -> NotFoundError:
    # Disabled reads as absent: the route does not exist on this deployment.
    return NotFoundError("Route", "http.not_found")


def _conversation_not_found() -> NotFoundError:
    return NotFoundError("Conversation", "assistant.conversation_not_found")


def _start_of_utc_day(now: datetime) -> datetime:
    return datetime(now.year, now.month, now.day, tzinfo=UTC)


def title_from(message: str) -> str:
    flat = re.sub(r"\s+", " ", message).strip()
    return flat if len(flat) <= 80 else f"{flat[:77].rstrip()}..."


def to_history(messages: Sequence[StoredMessage]) -> list[ChatMessage]:
    """Past turns as plain text. Older turns are dropped first once the history
    passes its budget — the orchestrator only needs enough to resolve "that"
    and "last week", and sub-agents never see any of it."""
    kept: list[ChatMessage] = []
    size = 0
    for message in reversed(messages):
        size += len(message.content)
        if size > HISTORY_CHARACTERS:
            break
        kept.insert(0, ChatMessage("user" if message.role == "USER" else "assistant", message.content))
    return kept


# ── A turn ────────────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class TurnEvent:
    type: Literal["delegation_started", "delegation_finished"]
    agent: AgentName
    query: str | None = None
    ok: bool | None = None
    duration_ms: int | None = None

    def to_data(self) -> dict[str, Any]:
        if self.type == "delegation_started":
            return {"type": self.type, "agent": self.agent, "query": self.query}
        return {"type": self.type, "agent": self.agent, "ok": self.ok, "durationMs": self.duration_ms}


OnEvent = Callable[[TurnEvent], None]


@dataclass(frozen=True, slots=True)
class TurnResult:
    conversation: Conversation
    reply: StoredMessage
    pending_actions: list[StoredPendingAction]


@dataclass(frozen=True, slots=True)
class Turn:
    """A validated turn, ready to run. Split from `begin` so a stream only
    opens once nothing can fail with a plain HTTP error."""

    conversation: Conversation
    user_message: StoredMessage
    run: Callable[[OnEvent | None], Awaitable[TurnResult]]


class Converse:
    def __init__(
        self,
        repository: AssistantRepository,
        settings: AssistantSettings,
        catalog: AgentCatalog,
        runner: AgentRunner,
        clock: Clock,
    ) -> None:
        self._repository = repository
        self._settings = settings
        self._catalog = catalog
        self._runner = runner
        self._clock = clock

    async def begin(self, scope: WorkspaceScope, *, message: str, conversation_id: str | None = None) -> Turn:
        if not self._settings.enabled:
            raise _disabled()

        used = await self._repository.tokens_used_since(
            scope.actor_user_id, _start_of_utc_day(self._clock.now())
        )
        if used >= self._settings.daily_token_limit:
            raise RateLimitedError(
                "You have reached today's assistant limit. It resets at midnight UTC.",
                "assistant.daily_limit_reached",
                {"limit": self._settings.daily_token_limit},
            )

        if conversation_id is None:
            conversation = await self._repository.create_conversation(scope, title_from(message))
        else:
            found = await self._repository.find_conversation(scope, conversation_id)
            if found is None:
                raise _conversation_not_found()
            conversation = found

        # History is read BEFORE this message is stored, so it is not doubled.
        history = to_history(await self._repository.recent_messages(conversation.id, HISTORY_MESSAGES))
        user_message = await self._repository.append_message(conversation.id, role="USER", content=message)

        async def run(on_event: OnEvent | None = None) -> TurnResult:
            return await self._run(scope, conversation, message, history, on_event or (lambda _: None))

        return Turn(conversation, user_message, run)

    async def _run(
        self,
        scope: WorkspaceScope,
        conversation: Conversation,
        message: str,
        history: list[ChatMessage],
        on_event: OnEvent,
    ) -> TurnResult:
        context = request_context(self._clock.now()) + (
            ""
            if scope.is_self
            else "\nThis is an HR reviewer working in another employee's workspace under audited elevated access. "
            '"My" and "I" in the question refer to that employee\'s workspace.'
        )
        delegations: list[Delegation] = []
        proposed: list[ProposedAction] = []
        citations: dict[str, Citation] = {}
        count = 0

        async def delegate(agent: AgentName, query: str) -> DelegationOutcome:
            nonlocal count
            count += 1
            if count > MAX_DELEGATIONS_PER_TURN:
                return DelegationOutcome(
                    ok=False,
                    answer=(
                        "Delegation limit reached for this message. Answer with what you already have and "
                        "suggest the user ask a narrower question."
                    ),
                    proposed_changes=[],
                )

            on_event(TurnEvent("delegation_started", agent, query=query))
            started = time.monotonic()
            # The guard's scope object, unchanged (§3.1).
            sub_agent = self._catalog.build(agent, scope)

            result: AgentRunResult | None = None
            failure = ""
            try:
                result = await asyncio.wait_for(
                    self._runner.run(sub_agent, query, context=context), DELEGATION_TIMEOUT_SECONDS
                )
            except TimeoutError:
                failure = (
                    f"The {agent} specialist did not answer within {DELEGATION_TIMEOUT_SECONDS:.0f} seconds."
                )
            except Exception:
                failure = f"The {agent} specialist failed."
                logger.exception("delegation_failed", agent=agent, conversation_id=conversation.id)

            duration_ms = math.floor((time.monotonic() - started) * 1000)
            ok = result.ok if result is not None else False
            # Logged in full, so a confused answer can be traced to the exact
            # query the specialist received (§3.1).
            logger.info(
                "delegation",
                conversation_id=conversation.id,
                agent=agent,
                query=query,
                ok=ok,
                duration_ms=duration_ms,
            )
            delegations.append(Delegation(agent, query, ok, duration_ms))
            on_event(TurnEvent("delegation_finished", agent, ok=ok, duration_ms=duration_ms))

            if result is None:
                return DelegationOutcome(ok=False, answer=failure, proposed_changes=[])

            await self._repository.record_usage(
                UsageRow(
                    scope.actor_user_id, conversation.id, agent, ok, result.usage, duration_ms, delegations=0
                )
            )
            proposed.extend(result.pending_actions)
            for citation in result.citations:
                citations[f"{citation.type}:{citation.id}"] = citation
            return DelegationOutcome(
                ok=ok,
                answer=result.answer,
                proposed_changes=[action.summary for action in result.pending_actions],
            )

        orchestrated = await self._runner.run(
            build_orchestrator(delegate),
            message,
            context=context,
            history=history,
            max_tool_calls_per_turn=MAX_DELEGATIONS_PER_STEP,
        )
        await self._repository.record_usage(
            UsageRow(
                scope.actor_user_id,
                conversation.id,
                "orchestrator",
                orchestrated.ok,
                orchestrated.usage,
                orchestrated.duration_ms,
                delegations=len(delegations),
            )
        )

        await self._repository.save_pending_actions(conversation.id, proposed)
        reply = await self._repository.append_message(
            conversation.id,
            role="ASSISTANT",
            content=orchestrated.answer,
            citations=list(citations.values())[:MAX_REPLY_CITATIONS],
            delegations=delegations,
        )
        proposed_ids = {action.id for action in proposed}
        pending = [
            action
            for action in await self._repository.list_pending_actions(conversation.id)
            if action.id in proposed_ids
        ]
        return TurnResult(conversation, reply, pending)


# ── Conversations ─────────────────────────────────────────────────────────


@dataclass(frozen=True, slots=True)
class ConversationDetail:
    conversation: Conversation
    messages: list[StoredMessage]
    pending_actions: list[StoredPendingAction]


class Conversations:
    def __init__(self, repository: AssistantRepository, settings: AssistantSettings) -> None:
        self._repository = repository
        self._settings = settings

    def _require_enabled(self) -> None:
        if not self._settings.enabled:
            raise _disabled()

    async def list(self, scope: WorkspaceScope) -> list[Conversation]:
        self._require_enabled()
        return await self._repository.list_conversations(scope, 50)

    async def get(self, scope: WorkspaceScope, id: str) -> ConversationDetail:
        self._require_enabled()
        conversation = await self._repository.find_conversation(scope, id)
        if conversation is None:
            raise _conversation_not_found()
        return ConversationDetail(
            conversation,
            await self._repository.recent_messages(id, 500),
            await self._repository.list_pending_actions(id),
        )

    async def delete(self, scope: WorkspaceScope, id: str) -> None:
        self._require_enabled()
        if not await self._repository.delete_conversation(scope, id):
            raise _conversation_not_found()


# ── The write-confirmation gate ───────────────────────────────────────────


def _parse_due(value: str | None) -> datetime | None:
    if value is None:
        return None
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo is not None else parsed.replace(tzinfo=UTC)


class ResolvePendingAction:
    """An agent's proposal becomes a change only here, on an explicit request
    from the same actor and subject, and it runs under THIS request's scope
    through the tasks module's own use cases — the ones the task screens use."""

    def __init__(
        self, repository: AssistantRepository, settings: AssistantSettings, tasks: TaskUseCases
    ) -> None:
        self._repository = repository
        self._settings = settings
        self._tasks = tasks

    async def confirm(self, scope: WorkspaceScope, id: str) -> StoredPendingAction:
        action = await self._claim(scope, id, "CONFIRMED")
        try:
            task_id = await self._perform(scope, action)
        except DomainError as error:
            await self._repository.resolve_pending_action(id, "FAILED", {"error": error.message})
        else:
            await self._repository.resolve_pending_action(id, "CONFIRMED", {"taskId": task_id})
        return await self._reload(scope, id)

    async def cancel(self, scope: WorkspaceScope, id: str) -> StoredPendingAction:
        await self._claim(scope, id, "CANCELLED")
        return await self._reload(scope, id)

    async def _claim(
        self, scope: WorkspaceScope, id: str, to: Literal["CONFIRMED", "CANCELLED"]
    ) -> StoredPendingAction:
        if not self._settings.enabled:
            raise _disabled()
        action = await self._repository.find_pending_action(scope, id)
        if action is None:
            raise NotFoundError("Pending action", "assistant.pending_action_not_found")
        if action.status != "PENDING" or not await self._repository.claim_pending_action(id, to):
            raise ConflictError(
                f"This change was already {action.status.lower()}", "assistant.pending_action_resolved"
            )
        return action

    async def _reload(self, scope: WorkspaceScope, id: str) -> StoredPendingAction:
        action = await self._repository.find_pending_action(scope, id)
        if action is None:
            raise NotFoundError("Pending action", "assistant.pending_action_not_found")
        return action

    async def _perform(self, scope: WorkspaceScope, action: StoredPendingAction) -> str:
        args = action.args
        if action.kind == "create_task":
            created = await self._tasks.create(
                scope,
                title=args["title"],
                description=args.get("description"),
                **({} if args.get("priority") is None else {"priority": args["priority"]}),
                due_at=_parse_due(args.get("dueAt")),
            )
            return created.id
        if action.kind == "update_task_priority":
            updated = await self._tasks.update(scope, TaskId(args["taskId"]), priority=args["priority"])
            return updated.id
        completed = await self._tasks.change_status(scope, TaskId(args["taskId"]), "DONE")
        return completed.id


# ── Usage and the harness ─────────────────────────────────────────────────


class AssistantUsage:
    def __init__(self, repository: AssistantRepository, clock: Clock) -> None:
        self._repository = repository
        self._clock = clock

    async def __call__(self, days: int) -> UsageSummary:
        return await self._repository.usage_summary(self._clock.now() - timedelta(days=days))


class RunAgent:
    """The Phase 7 harness: one sub-agent, one question, no orchestrator. How
    each agent is evaluated on its own, and how a bad orchestrator answer is
    narrowed down — re-run the exact delegation query against the agent alone."""

    def __init__(
        self, catalog: AgentCatalog, runner: AgentRunner, settings: AssistantSettings, clock: Clock
    ) -> None:
        self._catalog = catalog
        self._runner = runner
        self._settings = settings
        self._clock = clock

    async def __call__(self, scope: WorkspaceScope, *, agent: AgentName, query: str) -> AgentRunResult:
        if not self._settings.harness_enabled:
            raise _disabled()
        # `scope` is the guard's object, passed straight through (§3.1).
        return await self._runner.run(
            self._catalog.build(agent, scope), query, context=request_context(self._clock.now())
        )
