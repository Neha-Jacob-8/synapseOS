"""What the assistant needs from the outside world: a chat model, and storage
for conversations, proposed changes and usage."""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Literal

from synapseos.kernel import WorkspaceScope

# ── The model ─────────────────────────────────────────────────────────────
#
# A port rather than the Groq API directly, so the runtime, the agents and
# their tests never touch a vendor — tests drive agents with a scripted model
# that emits exactly the tool calls a case needs, which is the only way to
# test what an agent does with a hostile tool call deterministically.

Effort = Literal["low", "medium", "high"]
FinishReason = Literal["stop", "tool_calls", "length", "refused", "other"]
Role = Literal["system", "user", "assistant", "tool"]


@dataclass(frozen=True, slots=True)
class ToolCall:
    id: str
    name: str
    # Raw JSON text as the model produced it — parsed and validated by the runner.
    arguments: str


@dataclass(frozen=True, slots=True)
class ChatMessage:
    role: Role
    content: str | None
    tool_calls: tuple[ToolCall, ...] = ()
    tool_call_id: str | None = None


@dataclass(frozen=True, slots=True)
class ToolSpec:
    """What the model is shown of a tool: a name, what it is for, and a JSON Schema."""

    name: str
    description: str
    parameters: dict[str, Any]


@dataclass(frozen=True, slots=True)
class TokenUsage:
    prompt_tokens: int = 0
    completion_tokens: int = 0
    # Prompt tokens served from the provider's prefix cache (§3.4).
    cached_tokens: int = 0

    def __add__(self, other: TokenUsage) -> TokenUsage:
        return TokenUsage(
            self.prompt_tokens + other.prompt_tokens,
            self.completion_tokens + other.completion_tokens,
            self.cached_tokens + other.cached_tokens,
        )


ZERO_USAGE = TokenUsage()


@dataclass(frozen=True, slots=True)
class ChatCompletion:
    content: str | None
    tool_calls: tuple[ToolCall, ...]
    # `refused` covers a provider's safety filter declining to answer. A normal
    # outcome, not an exception: an agent turns it into an error result rather
    # than taking down the conversation that called it (§3.1).
    finish_reason: FinishReason
    usage: TokenUsage = ZERO_USAGE


class ChatModelError(Exception):
    def __init__(self, message: str, kind: Literal["unavailable", "rate_limited", "rejected"]) -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind


class ChatModel(ABC):
    @property
    @abstractmethod
    def is_available(self) -> bool: ...

    @abstractmethod
    async def complete(
        self,
        *,
        messages: Sequence[ChatMessage],
        tools: Sequence[ToolSpec],
        effort: Effort,
        max_tokens: int | None = None,
    ) -> ChatCompletion: ...


# ── Storage ───────────────────────────────────────────────────────────────

CitationType = Literal["TASK", "MEETING", "DOCUMENT"]
PendingActionKind = Literal["create_task", "update_task_priority", "complete_task"]
PendingActionStatus = Literal["PENDING", "CONFIRMED", "CANCELLED", "FAILED"]


@dataclass(frozen=True, slots=True)
class Citation:
    """A link from an answer back to the record it came from."""

    type: CitationType
    id: str
    title: str


@dataclass(frozen=True, slots=True)
class PendingActionDraft:
    """A change an agent wants to make, waiting for the user to confirm it.

    A closed set of kinds, each mapped to one tasks use case by the executor,
    so an agent cannot propose anything the confirmation step does not know
    how to run — and cannot smuggle a target user in, because no kind's args
    has a field for one. The scope used at execution is the confirming
    request's, never the proposal's. `args` keeps the stored camelCase keys."""

    kind: PendingActionKind
    summary: str
    args: dict[str, Any]


@dataclass(frozen=True, slots=True)
class ProposedAction:
    id: str
    kind: PendingActionKind
    summary: str
    args: dict[str, Any]


@dataclass(frozen=True, slots=True)
class Conversation:
    id: str
    actor_id: str
    subject_user_id: str
    title: str
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True, slots=True)
class Delegation:
    agent: str
    query: str
    ok: bool
    duration_ms: int


@dataclass(frozen=True, slots=True)
class StoredMessage:
    id: str
    role: Literal["USER", "ASSISTANT"]
    content: str
    citations: list[Citation]
    delegations: list[Delegation]
    created_at: datetime


@dataclass(frozen=True, slots=True)
class StoredPendingAction:
    id: str
    conversation_id: str
    kind: PendingActionKind
    summary: str
    args: dict[str, Any]
    status: PendingActionStatus
    result: dict[str, Any] | None
    created_at: datetime
    resolved_at: datetime | None


@dataclass(frozen=True, slots=True)
class UsageRow:
    actor_id: str
    conversation_id: str | None
    agent: str
    ok: bool
    usage: TokenUsage
    duration_ms: int
    delegations: int


@dataclass(frozen=True, slots=True)
class AgentUsageSummary:
    agent: str
    runs: int
    failures: int
    prompt_tokens: int
    completion_tokens: int
    cached_tokens: int
    average_duration_ms: int


@dataclass(frozen=True, slots=True)
class UsageSummary:
    agents: list[AgentUsageSummary]
    turns: int
    average_delegations_per_turn: float


class AssistantRepository(ABC):
    """Conversations are reachable only through a scope, and only by the SAME
    actor and subject that created them: an HR conversation about an employee
    is invisible to that employee and cannot be continued under a different
    subject."""

    @abstractmethod
    async def create_conversation(self, scope: WorkspaceScope, title: str) -> Conversation: ...

    @abstractmethod
    async def find_conversation(self, scope: WorkspaceScope, id: str) -> Conversation | None: ...

    @abstractmethod
    async def list_conversations(self, scope: WorkspaceScope, limit: int) -> list[Conversation]: ...

    @abstractmethod
    async def delete_conversation(self, scope: WorkspaceScope, id: str) -> bool: ...

    @abstractmethod
    async def recent_messages(self, conversation_id: str, limit: int) -> list[StoredMessage]:
        """Most recent last."""

    @abstractmethod
    async def append_message(
        self,
        conversation_id: str,
        *,
        role: Literal["USER", "ASSISTANT"],
        content: str,
        citations: Sequence[Citation] = (),
        delegations: Sequence[Delegation] = (),
    ) -> StoredMessage: ...

    @abstractmethod
    async def save_pending_actions(self, conversation_id: str, actions: Sequence[ProposedAction]) -> None: ...

    @abstractmethod
    async def list_pending_actions(self, conversation_id: str) -> list[StoredPendingAction]: ...

    @abstractmethod
    async def find_pending_action(self, scope: WorkspaceScope, id: str) -> StoredPendingAction | None:
        """Scoped like a conversation: through the actor and subject of the one that proposed it."""

    @abstractmethod
    async def claim_pending_action(self, id: str, status: Literal["CONFIRMED", "CANCELLED"]) -> bool:
        """PENDING → `status`. False if it was no longer pending — the
        compare-and-set that stops a double click running it twice."""

    @abstractmethod
    async def resolve_pending_action(
        self, id: str, status: Literal["CONFIRMED", "CANCELLED", "FAILED"], result: dict[str, Any] | None
    ) -> None: ...

    @abstractmethod
    async def record_usage(self, row: UsageRow) -> None: ...

    @abstractmethod
    async def tokens_used_since(self, actor_id: str, since: datetime) -> int: ...

    @abstractmethod
    async def usage_summary(self, since: datetime) -> UsageSummary: ...


@dataclass
class AssistantSettings:
    """The assistant's switches, mutable so a test can turn the feature off or
    shrink the quota without touching process-wide configuration."""

    # Off: every chat route answers 404 — the Phase 8 release gate.
    enabled: bool = True
    # Prompt + completion tokens one person may spend per UTC day (§3.4).
    daily_token_limit: int = 500_000
    # The single-agent harness route; never on in production.
    harness_enabled: bool = False
