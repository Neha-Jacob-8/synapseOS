"""Conversations, messages, proposed changes and usage in Postgres."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any, Literal

from sqlalchemy import and_, delete, func, insert, null, select, update
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.schema import (
    assistant_conversations,
    assistant_messages,
    assistant_pending_actions,
    assistant_usage,
)
from synapseos.kernel import WorkspaceScope, new_id, utc_now
from synapseos.modules.assistant.application.ports import (
    AgentUsageSummary,
    AssistantRepository,
    Citation,
    Conversation,
    Delegation,
    ProposedAction,
    StoredMessage,
    StoredPendingAction,
    UsageRow,
    UsageSummary,
)

conversations, messages, actions, usage = (
    assistant_conversations,
    assistant_messages,
    assistant_pending_actions,
    assistant_usage,
)


def _owned(scope: WorkspaceScope) -> Any:
    """The (actor, subject) pair every conversation read is matched on."""
    return and_(
        conversations.c.actor_id == scope.actor_user_id,
        conversations.c.subject_user_id == scope.subject_user_id,
    )


def _conversation(row: Any) -> Conversation:
    return Conversation(
        id=str(row.id),
        actor_id=str(row.actor_id),
        subject_user_id=str(row.subject_user_id),
        title=row.title,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def _citations(value: object) -> list[Citation]:
    items = value if isinstance(value, list) else []
    return [Citation(item["type"], item["id"], item["title"]) for item in items if isinstance(item, dict)]


def _delegations(value: object) -> list[Delegation]:
    items = value if isinstance(value, list) else []
    return [
        Delegation(item["agent"], item["query"], bool(item["ok"]), int(item["durationMs"]))
        for item in items
        if isinstance(item, dict)
    ]


def _message(row: Any) -> StoredMessage:
    return StoredMessage(
        id=str(row.id),
        role=row.role,
        content=row.content,
        citations=_citations(row.citations),
        delegations=_delegations(row.delegations),
        created_at=row.created_at,
    )


def _pending(row: Any) -> StoredPendingAction:
    return StoredPendingAction(
        id=str(row.id),
        conversation_id=str(row.conversation_id),
        kind=row.kind,
        summary=row.summary,
        args=dict(row.args),
        status=row.status,
        result=row.result if isinstance(row.result, dict) else None,
        created_at=row.created_at,
        resolved_at=row.resolved_at,
    )


class SqlAssistantRepository(AssistantRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def create_conversation(self, scope: WorkspaceScope, title: str) -> Conversation:
        async with self._db.begin() as conn:
            row = (
                await conn.execute(
                    insert(conversations)
                    .values(
                        id=new_id(),
                        actor_id=scope.actor_user_id,
                        subject_user_id=scope.subject_user_id,
                        title=title,
                        updated_at=utc_now(),
                    )
                    .returning(conversations)
                )
            ).one()
        return _conversation(row)

    async def find_conversation(self, scope: WorkspaceScope, id: str) -> Conversation | None:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(select(conversations).where(conversations.c.id == id, _owned(scope)))
            ).first()
        return None if row is None else _conversation(row)

    async def list_conversations(self, scope: WorkspaceScope, limit: int) -> list[Conversation]:
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(conversations)
                .where(_owned(scope))
                .order_by(conversations.c.updated_at.desc())
                .limit(limit)
            )
            return [_conversation(row) for row in rows]

    async def delete_conversation(self, scope: WorkspaceScope, id: str) -> bool:
        async with self._db.begin() as conn:
            result = await conn.execute(delete(conversations).where(conversations.c.id == id, _owned(scope)))
        return bool(result.rowcount)

    async def recent_messages(self, conversation_id: str, limit: int) -> list[StoredMessage]:
        async with self._db.connect() as conn:
            rows = (
                await conn.execute(
                    select(messages)
                    .where(messages.c.conversation_id == conversation_id)
                    # Timestamps are millisecond-precise, so a fast reply can tie
                    # with its question; within one instant the answer is newer
                    # (the enum sorts USER before ASSISTANT).
                    .order_by(messages.c.created_at.desc(), messages.c.role.desc())
                    .limit(limit)
                )
            ).all()
        return [_message(row) for row in reversed(rows)]

    async def append_message(
        self,
        conversation_id: str,
        *,
        role: Literal["USER", "ASSISTANT"],
        content: str,
        citations: Sequence[Citation] = (),
        delegations: Sequence[Delegation] = (),
    ) -> StoredMessage:
        async with self._db.begin() as conn:
            row = (
                await conn.execute(
                    insert(messages)
                    .values(
                        conversation_id=conversation_id,
                        role=role,
                        content=content,
                        citations=[{"type": c.type, "id": c.id, "title": c.title} for c in citations],
                        delegations=[
                            {"agent": d.agent, "query": d.query, "ok": d.ok, "durationMs": d.duration_ms}
                            for d in delegations
                        ],
                    )
                    .returning(messages)
                )
            ).one()
            # Touch the conversation so the list orders by last activity.
            await conn.execute(
                update(conversations)
                .where(conversations.c.id == conversation_id)
                .values(updated_at=utc_now())
            )
        return _message(row)

    async def save_pending_actions(self, conversation_id: str, proposed: Sequence[ProposedAction]) -> None:
        if not proposed:
            return
        async with self._db.begin() as conn:
            await conn.execute(
                insert(actions),
                [
                    {
                        "id": action.id,
                        "conversation_id": conversation_id,
                        "kind": action.kind,
                        "summary": action.summary,
                        "args": action.args,
                    }
                    for action in proposed
                ],
            )

    async def list_pending_actions(self, conversation_id: str) -> list[StoredPendingAction]:
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(actions)
                .where(actions.c.conversation_id == conversation_id)
                .order_by(actions.c.created_at)
            )
            return [_pending(row) for row in rows]

    async def find_pending_action(self, scope: WorkspaceScope, id: str) -> StoredPendingAction | None:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(
                    select(actions)
                    .join(conversations, conversations.c.id == actions.c.conversation_id)
                    .where(actions.c.id == id, _owned(scope))
                )
            ).first()
        return None if row is None else _pending(row)

    async def claim_pending_action(self, id: str, status: Literal["CONFIRMED", "CANCELLED"]) -> bool:
        async with self._db.begin() as conn:
            result = await conn.execute(
                update(actions)
                .where(actions.c.id == id, actions.c.status == "PENDING")
                .values(status=status, resolved_at=utc_now())
            )
        return result.rowcount == 1

    async def resolve_pending_action(
        self, id: str, status: Literal["CONFIRMED", "CANCELLED", "FAILED"], result: dict[str, Any] | None
    ) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                update(actions)
                .where(actions.c.id == id)
                .values(status=status, result=null() if result is None else result, resolved_at=utc_now())
            )

    async def record_usage(self, row: UsageRow) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                insert(usage).values(
                    actor_id=row.actor_id,
                    conversation_id=row.conversation_id,
                    agent=row.agent,
                    ok=row.ok,
                    prompt_tokens=row.usage.prompt_tokens,
                    completion_tokens=row.usage.completion_tokens,
                    cached_tokens=row.usage.cached_tokens,
                    duration_ms=row.duration_ms,
                    delegations=row.delegations,
                )
            )

    async def tokens_used_since(self, actor_id: str, since: datetime) -> int:
        async with self._db.connect() as conn:
            total = (
                await conn.execute(
                    select(
                        func.coalesce(func.sum(usage.c.prompt_tokens + usage.c.completion_tokens), 0)
                    ).where(usage.c.actor_id == actor_id, usage.c.created_at >= since)
                )
            ).scalar_one()
        return int(total)

    async def usage_summary(self, since: datetime) -> UsageSummary:
        recent = usage.c.created_at >= since
        async with self._db.connect() as conn:
            groups = (
                await conn.execute(
                    select(
                        usage.c.agent,
                        func.count().label("runs"),
                        func.count().filter(usage.c.ok.is_(False)).label("failures"),
                        func.coalesce(func.sum(usage.c.prompt_tokens), 0).label("prompt"),
                        func.coalesce(func.sum(usage.c.completion_tokens), 0).label("completion"),
                        func.coalesce(func.sum(usage.c.cached_tokens), 0).label("cached"),
                        func.coalesce(func.avg(usage.c.duration_ms), 0).label("duration"),
                    )
                    .where(recent)
                    .group_by(usage.c.agent)
                    .order_by(usage.c.agent)
                )
            ).all()
            turns = (
                await conn.execute(
                    select(func.count(), func.coalesce(func.avg(usage.c.delegations), 0)).where(
                        recent, usage.c.agent == "orchestrator"
                    )
                )
            ).one()
        return UsageSummary(
            agents=[
                AgentUsageSummary(
                    agent=row.agent,
                    runs=row.runs,
                    failures=row.failures,
                    prompt_tokens=int(row.prompt),
                    completion_tokens=int(row.completion),
                    cached_tokens=int(row.cached),
                    average_duration_ms=int(float(row.duration) + 0.5),
                )
                for row in groups
            ],
            turns=int(turns[0]),
            average_delegations_per_turn=round(float(turns[1]) * 100) / 100,
        )
