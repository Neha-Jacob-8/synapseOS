"""`/assistant` — the chat surface (Phase 8), the per-agent usage report, and
the Phase 7 single-agent harness.

One more destination alongside the standard screens, never instead of them:
everything here is also doable without it, and with ASSISTANT_ENABLED off
every chat route answers 404. Workspace-scoped like every content route, so
HR elevated access works the same way, and a conversation is bound to that
actor and subject.
"""

from __future__ import annotations

import asyncio
import contextlib
from collections.abc import AsyncIterator
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Query, Request, Response, status
from fastapi.responses import StreamingResponse
from pydantic import Field, StringConstraints

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import RequestBody, ResponseBody
from synapseos.kernel import DomainError, ValidationError, is_uuid, iso
from synapseos.modules.assistant.application.ports import (
    Conversation,
    PendingActionKind,
    PendingActionStatus,
    StoredMessage,
    StoredPendingAction,
)
from synapseos.modules.assistant.application.runtime import AGENT_NAMES, AgentName, AgentRunResult, to_json
from synapseos.modules.assistant.application.use_cases import TurnEvent, TurnResult

router = APIRouter(prefix="/assistant", tags=["assistant"])

# ── Bodies ────────────────────────────────────────────────────────────────


class SendMessageDto(RequestBody):
    conversationId: str | None = Field(
        default=None,
        description="Continue this conversation. Omit to start a new one.",
        json_schema_extra={"format": "uuid"},
    )
    message: Annotated[str, StringConstraints(min_length=1, max_length=4_000)] = Field(
        examples=["Summarise my last meeting and show related open tasks."]
    )


class RunAgentDto(RequestBody):
    query: Annotated[str, StringConstraints(min_length=1, max_length=2_000)] = Field(
        examples=["What is overdue this week?"]
    )


# ── Responses ─────────────────────────────────────────────────────────────


class CitationResponse(ResponseBody):
    type: Literal["TASK", "MEETING", "DOCUMENT"]
    id: str = Field(json_schema_extra={"format": "uuid"})
    title: str


class DelegationResponse(ResponseBody):
    agent: AgentName
    query: str = Field(description="The exact question the specialist received.")
    ok: bool
    durationMs: int


class ChatMessageResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    role: Literal["USER", "ASSISTANT"]
    content: str
    citations: list[CitationResponse] = Field(description="Records the answer drew on.")
    delegations: list[DelegationResponse]
    createdAt: str = Field(json_schema_extra={"format": "date-time"})


class StoredPendingActionResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    kind: PendingActionKind
    summary: str = Field(description="What confirming will do, in words.")
    status: PendingActionStatus
    result: dict[str, Any] | None = Field(
        description="After confirming: { taskId } on success, { error } on failure."
    )
    createdAt: str = Field(json_schema_extra={"format": "date-time"})
    resolvedAt: str | None = Field(json_schema_extra={"format": "date-time"})


class ChatTurnResponse(ResponseBody):
    conversationId: str = Field(json_schema_extra={"format": "uuid"})
    reply: ChatMessageResponse
    pendingActions: list[StoredPendingActionResponse] = Field(
        description="Changes proposed in this turn. Nothing changes until each is confirmed."
    )


class ConversationResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    subjectUserId: str = Field(description="Whose workspace it reads.", json_schema_extra={"format": "uuid"})
    createdAt: str = Field(json_schema_extra={"format": "date-time"})
    updatedAt: str = Field(json_schema_extra={"format": "date-time"})


class ConversationListResponse(ResponseBody):
    items: list[ConversationResponse]


class ConversationDetailResponse(ResponseBody):
    conversation: ConversationResponse
    messages: list[ChatMessageResponse]
    pendingActions: list[StoredPendingActionResponse]


class AgentUsageResponse(ResponseBody):
    agent: str = Field(description="orchestrator, task, meeting, document or search.")
    runs: int
    failures: int
    promptTokens: int
    completionTokens: int
    cachedTokens: int
    averageDurationMs: int


class AssistantUsageResponse(ResponseBody):
    days: int
    turns: int = Field(description="User turns answered.")
    averageDelegationsPerTurn: float = Field(
        description="Average specialists consulted per turn. A rising value is the earliest sign of routing drift."
    )
    agents: list[AgentUsageResponse]


class TokenUsageResponse(ResponseBody):
    promptTokens: int
    completionTokens: int
    cachedTokens: int = Field(description="Prompt tokens served from the provider cache.")


class ToolCallResponse(ResponseBody):
    name: str
    ok: bool
    error: str | None = None


class PendingActionResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    kind: PendingActionKind
    summary: str = Field(description="What will happen if the user confirms.")


class AgentRunResponse(ResponseBody):
    agent: AgentName
    ok: bool = Field(description="False on a refusal, model failure, or step limit.")
    answer: str
    toolCalls: list[ToolCallResponse]
    pendingActions: list[PendingActionResponse] = Field(
        description="Changes the agent proposed. Nothing has been changed."
    )
    usage: TokenUsageResponse
    iterations: int
    durationMs: int


# ── Mapping ───────────────────────────────────────────────────────────────


def conversation_response(conversation: Conversation) -> ConversationResponse:
    return ConversationResponse(
        id=conversation.id,
        title=conversation.title,
        subjectUserId=conversation.subject_user_id,
        createdAt=iso(conversation.created_at),
        updatedAt=iso(conversation.updated_at),
    )


def message_response(message: StoredMessage) -> ChatMessageResponse:
    return ChatMessageResponse(
        id=message.id,
        role=message.role,
        content=message.content,
        citations=[CitationResponse(type=c.type, id=c.id, title=c.title) for c in message.citations],
        delegations=[
            DelegationResponse(agent=d.agent, query=d.query, ok=d.ok, durationMs=d.duration_ms)
            for d in message.delegations
        ],
        createdAt=iso(message.created_at),
    )


def pending_action_response(action: StoredPendingAction) -> StoredPendingActionResponse:
    return StoredPendingActionResponse(
        id=action.id,
        kind=action.kind,
        summary=action.summary,
        status=action.status,
        result=action.result,
        createdAt=iso(action.created_at),
        resolvedAt=None if action.resolved_at is None else iso(action.resolved_at),
    )


def turn_response(result: TurnResult) -> ChatTurnResponse:
    return ChatTurnResponse(
        conversationId=result.conversation.id,
        reply=message_response(result.reply),
        pendingActions=[pending_action_response(action) for action in result.pending_actions],
    )


def run_response(result: AgentRunResult) -> AgentRunResponse:
    return AgentRunResponse(
        agent=result.agent,
        ok=result.ok,
        answer=result.answer,
        toolCalls=[
            ToolCallResponse(name=call.name, ok=call.ok, error=call.error) for call in result.tool_calls
        ],
        pendingActions=[
            PendingActionResponse(id=action.id, kind=action.kind, summary=action.summary)
            for action in result.pending_actions
        ],
        usage=TokenUsageResponse(
            promptTokens=result.usage.prompt_tokens,
            completionTokens=result.usage.completion_tokens,
            cachedTokens=result.usage.cached_tokens,
        ),
        iterations=result.iterations,
        durationMs=result.duration_ms,
    )


def _id(value: str, name: str) -> str:
    if not is_uuid(value):
        raise ValidationError(f"{name} must be a UUID", f"request.invalid_{name}")
    return value


# ── Chat ──────────────────────────────────────────────────────────────────


@router.post(
    "/chat",
    operation_id="Assistant_chat",
    summary="Send a message and wait for the reply",
    description=(
        "Starts a conversation when `conversationId` is omitted. The reply cites the records it drew on; "
        "proposed changes come back as pending actions that do nothing until confirmed. Prefer "
        "/assistant/chat/stream in a UI — a turn can take several seconds."
    ),
    responses={
        404: {"description": "Unknown conversation, or the assistant is disabled."},
        429: {"description": "Daily assistant limit reached."},
        503: {"description": "No model is configured."},
    },
)
@route_policy(workspace_scope=True, rate_limit="model")
async def chat(request: Request, scope: CurrentScope, body: SendMessageDto) -> ChatTurnResponse:
    conversation_id = None if body.conversationId is None else _id(body.conversationId, "conversationId")
    turn = await container_of(request).assistant.converse.begin(
        scope, message=body.message, conversation_id=conversation_id
    )
    return turn_response(await turn.run(None))


def _event(name: str, data: Any) -> bytes:
    return f"event: {name}\ndata: {to_json(data)}\n\n".encode()


@router.post(
    "/chat/stream",
    operation_id="Assistant_stream",
    summary="Send a message and stream progress (Server-Sent Events)",
    description=(
        "Events: `conversation` { conversationId } first; `delegation_started` { agent, query } and "
        "`delegation_finished` { agent, ok, durationMs } as specialists are consulted; then `reply` with the "
        "same body as POST /assistant/chat, or `error` { code, detail }. Problems found before the stream "
        "opens (validation, 404, 429, 503) are ordinary HTTP errors."
    ),
    response_class=StreamingResponse,
    responses={
        200: {"description": "An event stream.", "content": {"text/event-stream": {}}},
        404: {"description": "Unknown conversation, or the assistant is disabled."},
        429: {"description": "Daily assistant limit reached."},
    },
)
@route_policy(workspace_scope=True, rate_limit="model")
async def stream(request: Request, scope: CurrentScope, body: SendMessageDto) -> StreamingResponse:
    # Everything that can fail as a normal HTTP error happens before the first
    # byte of the stream.
    conversation_id = None if body.conversationId is None else _id(body.conversationId, "conversationId")
    turn = await container_of(request).assistant.converse.begin(
        scope, message=body.message, conversation_id=conversation_id
    )

    async def events() -> AsyncIterator[bytes]:
        queue: asyncio.Queue[TurnEvent] = asyncio.Queue()
        yield _event("conversation", {"conversationId": turn.conversation.id})
        running = asyncio.ensure_future(turn.run(queue.put_nowait))
        try:
            while not running.done() or not queue.empty():
                getter = asyncio.ensure_future(queue.get())
                await asyncio.wait({getter, running}, return_when=asyncio.FIRST_COMPLETED)
                if getter.done():
                    event = getter.result()
                    yield _event(event.type, event.to_data())
                else:
                    getter.cancel()
            try:
                result = running.result()
            except DomainError as error:
                yield _event("error", {"code": error.code, "detail": error.message})
            except Exception:
                yield _event("error", {"code": "internal", "detail": "The assistant failed to answer."})
            else:
                yield _event("reply", turn_response(result).model_dump(mode="json"))
        finally:
            # A client that went away does not leave a turn running unobserved.
            if not running.done():
                running.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await running

    return StreamingResponse(
        events(),
        media_type="text/event-stream; charset=utf-8",
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


@router.get(
    "/conversations",
    operation_id="Assistant_conversations",
    summary="List conversations for this workspace, most recent first",
)
@route_policy(workspace_scope=True)
async def conversations(request: Request, scope: CurrentScope) -> ConversationListResponse:
    items = await container_of(request).assistant.conversations.list(scope)
    return ConversationListResponse(items=[conversation_response(c) for c in items])


@router.get(
    "/conversations/{conversationId}",
    operation_id="Assistant_conversation",
    summary="Get a conversation with its messages and proposed changes",
)
@route_policy(workspace_scope=True)
async def conversation(
    request: Request, scope: CurrentScope, conversationId: str
) -> ConversationDetailResponse:
    detail = await container_of(request).assistant.conversations.get(
        scope, _id(conversationId, "conversationId")
    )
    return ConversationDetailResponse(
        conversation=conversation_response(detail.conversation),
        messages=[message_response(m) for m in detail.messages],
        pendingActions=[pending_action_response(a) for a in detail.pending_actions],
    )


@router.delete(
    "/conversations/{conversationId}",
    operation_id="Assistant_remove",
    summary="Delete a conversation",
    status_code=status.HTTP_204_NO_CONTENT,
    response_class=Response,
)
@route_policy(workspace_scope=True)
async def remove(request: Request, scope: CurrentScope, conversationId: str) -> Response:
    await container_of(request).assistant.conversations.delete(scope, _id(conversationId, "conversationId"))
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/pending-actions/{actionId}/confirm",
    operation_id="Assistant_confirm",
    summary="Confirm a change the assistant proposed — the only way it takes effect",
    description=(
        "Runs under this request's scope, which must match the conversation that proposed it. Status becomes "
        "CONFIRMED with { taskId }, or FAILED with { error }."
    ),
    responses={409: {"description": "Already confirmed or cancelled."}},
)
@route_policy(workspace_scope=True)
async def confirm(request: Request, scope: CurrentScope, actionId: str) -> StoredPendingActionResponse:
    action = await container_of(request).assistant.pending_actions.confirm(scope, _id(actionId, "actionId"))
    return pending_action_response(action)


@router.post(
    "/pending-actions/{actionId}/cancel",
    operation_id="Assistant_cancel",
    summary="Cancel a proposed change",
    responses={409: {"description": "Already confirmed or cancelled."}},
)
@route_policy(workspace_scope=True)
async def cancel(request: Request, scope: CurrentScope, actionId: str) -> StoredPendingActionResponse:
    action = await container_of(request).assistant.pending_actions.cancel(scope, _id(actionId, "actionId"))
    return pending_action_response(action)


# ── Usage ─────────────────────────────────────────────────────────────────


@router.get(
    "/usage",
    operation_id="AssistantUsage_get",
    summary="Assistant usage per agent, and delegations per turn",
)
@route_policy(capability="org_settings:manage")
async def usage(request: Request, days: Annotated[int, Query(ge=1, le=90)] = 7) -> AssistantUsageResponse:
    """Counts only — no conversation content — so it sits with organisation
    settings rather than workspace access (§3.4)."""
    summary = await container_of(request).assistant.usage(days)
    return AssistantUsageResponse(
        days=days,
        turns=summary.turns,
        averageDelegationsPerTurn=summary.average_delegations_per_turn,
        agents=[
            AgentUsageResponse(
                agent=row.agent,
                runs=row.runs,
                failures=row.failures,
                promptTokens=row.prompt_tokens,
                completionTokens=row.completion_tokens,
                cachedTokens=row.cached_tokens,
                averageDurationMs=row.average_duration_ms,
            )
            for row in summary.agents
        ],
    )


# ── The harness ───────────────────────────────────────────────────────────


@router.post(
    "/agents/{agent}/run",
    operation_id="AssistantHarness_run",
    summary="Development only — run one sub-agent against one question",
    description=(
        "Returns the answer, every tool call, and any proposed changes (which are NOT applied). 404 unless "
        "ASSISTANT_HARNESS_ENABLED is set; never available in production."
    ),
    response_model_exclude_none=True,
    responses={503: {"description": "No model is configured."}},
)
@route_policy(workspace_scope=True, rate_limit="model")
async def run_agent(request: Request, scope: CurrentScope, agent: str, body: RunAgentDto) -> AgentRunResponse:
    if agent not in AGENT_NAMES:
        raise ValidationError(f"agent must be one of {', '.join(AGENT_NAMES)}", "request.invalid_agent")
    result = await container_of(request).assistant.run_agent(scope, agent=agent, query=body.query)
    return run_response(result)
