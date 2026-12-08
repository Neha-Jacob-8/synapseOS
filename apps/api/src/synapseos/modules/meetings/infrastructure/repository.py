"""Meetings, their transcripts and action items in Postgres.

Every query carries the owner predicate on the row itself (§1.3 invariant 4) —
transcript lines and action items included, never inferred from a meeting
lookup done elsewhere.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Final

from sqlalchemy import and_, delete, func, insert, null, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

from synapseos.infra.outbox import write_events, write_outbox
from synapseos.infra.schema import action_items, meetings, transcript_segments
from synapseos.kernel import ActionItemId, MeetingId, TaskId, UserId, WorkspaceScope, new_id
from synapseos.modules.meetings.application.ports import (
    ActionItemRepository,
    MeetingPage,
    MeetingQuery,
    MeetingRepository,
)
from synapseos.modules.meetings.domain import (
    ActionItem,
    Meeting,
    ProposedActionItem,
    TranscriptLine,
    TranscriptSegment,
)

# A two-hour meeting is well over a thousand rows; one INSERT with tens of
# thousands of bound parameters runs into Postgres's 65,535 ceiling sooner
# than it looks.
SEGMENT_BATCH: Final = 500

_LINE_COLUMNS: Final = (
    transcript_segments.c.position,
    transcript_segments.c.start_ms,
    transcript_segments.c.end_ms,
    transcript_segments.c.speaker,
    transcript_segments.c.text,
    transcript_segments.c.original_text,
    transcript_segments.c.edited_at,
)


def _string_list(value: object) -> list[str] | None:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else None


def to_meeting(row: Any) -> Meeting:
    return Meeting(
        id=MeetingId(row.id),
        owner_id=UserId(row.owner_id),
        title=row.title,
        recorded_at=row.recorded_at,
        filename=row.filename,
        mime_type=row.mime_type,
        size_bytes=row.size_bytes,
        storage_key=row.storage_key,
        language_hint=row.language_hint,
        status=row.status,
        failure_reason=row.failure_reason,
        detected_language=row.detected_language,
        duration_ms=row.duration_ms,
        segment_count=row.segment_count,
        summary=row.summary,
        key_points=_string_list(row.key_points),
        uploaded_at=row.uploaded_at,
        transcribed_at=row.transcribed_at,
        summarised_at=row.summarised_at,
        transcript_edited_at=row.transcript_edited_at,
    )


def _to_line(row: Any) -> TranscriptLine:
    return TranscriptLine(
        position=row.position,
        start_ms=row.start_ms,
        end_ms=row.end_ms,
        speaker=row.speaker,
        text=row.text,
        original_text=row.original_text,
        edited_at=row.edited_at,
    )


def to_action_item(row: Any) -> ActionItem:
    return ActionItem(
        id=ActionItemId(row.id),
        meeting_id=MeetingId(row.meeting_id),
        owner_id=UserId(row.owner_id),
        position=row.position,
        description=row.description,
        assignee_name=row.assignee_name,
        due_hint=row.due_hint,
        source_start_ms=row.source_start_ms,
        status=row.status,
        task_id=None if row.task_id is None else TaskId(row.task_id),
        created_at=row.created_at,
        resolved_at=row.resolved_at,
    )


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlMeetingRepository(MeetingRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def _one(self, *where: Any) -> Meeting | None:
        async with self._db.connect() as conn:
            row = (await conn.execute(select(meetings).where(*where))).first()
        return None if row is None else to_meeting(row)

    async def find_by_id(self, scope: WorkspaceScope, id: MeetingId) -> Meeting | None:
        return await self._one(meetings.c.id == id, meetings.c.owner_id == scope.subject_user_id)

    async def find_for_worker(self, id: MeetingId, owner_id: UserId) -> Meeting | None:
        return await self._one(meetings.c.id == id, meetings.c.owner_id == owner_id)

    async def search(self, scope: WorkspaceScope, query: MeetingQuery) -> MeetingPage:
        conditions: list[Any] = [meetings.c.owner_id == scope.subject_user_id]
        if query.status is not None:
            conditions.append(meetings.c.status.in_(list(query.status)))
        if query.search is not None and query.search.strip():
            conditions.append(meetings.c.title.ilike(f"%{_escape_like(query.search)}%"))
        where = and_(*conditions)
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(meetings)
                .where(where)
                # Most recent meeting first; upload time when the uploader did
                # not say when it happened.
                .order_by(meetings.c.recorded_at.desc().nulls_last(), meetings.c.uploaded_at.desc())
                .limit(query.limit)
                .offset(query.offset)
            )
            items = [to_meeting(row) for row in rows]
            total = (await conn.execute(select(func.count()).select_from(meetings).where(where))).scalar_one()
        return MeetingPage(items=items, total=total)

    async def find_transcript(self, scope: WorkspaceScope, id: MeetingId) -> list[TranscriptLine]:
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(*_LINE_COLUMNS)
                .where(
                    transcript_segments.c.meeting_id == id,
                    transcript_segments.c.owner_id == scope.subject_user_id,
                )
                .order_by(transcript_segments.c.position)
            )
            return [_to_line(row) for row in rows]

    async def find_transcript_for_worker(self, id: MeetingId, owner_id: UserId) -> list[TranscriptSegment]:
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(
                    transcript_segments.c.start_ms,
                    transcript_segments.c.end_ms,
                    transcript_segments.c.speaker,
                    transcript_segments.c.text,
                )
                .where(transcript_segments.c.meeting_id == id, transcript_segments.c.owner_id == owner_id)
                .order_by(transcript_segments.c.position)
            )
            return [TranscriptSegment(row.start_ms, row.end_ms, row.speaker, row.text) for row in rows]

    async def save_transcript_correction(
        self, scope: WorkspaceScope, meeting: Meeting, position: int, text: str | None
    ) -> TranscriptLine | None:
        events = meeting.pull_events()
        async with self._db.begin() as conn:
            line = (
                await conn.execute(
                    select(
                        transcript_segments.c.id,
                        transcript_segments.c.text,
                        transcript_segments.c.original_text,
                    )
                    .where(
                        transcript_segments.c.meeting_id == meeting.id,
                        transcript_segments.c.owner_id == scope.subject_user_id,
                        transcript_segments.c.position == position,
                    )
                    .with_for_update()
                )
            ).first()
            if line is None:
                return None
            values: dict[str, Any] = (
                # Revert: back to what transcription produced, if it was ever changed.
                {
                    "text": line.text if line.original_text is None else line.original_text,
                    "original_text": None,
                    "edited_at": None,
                }
                if text is None
                else {
                    "text": text,
                    # Kept on the FIRST correction only, so revert always
                    # reaches the machine text.
                    "original_text": line.original_text if line.original_text is not None else line.text,
                    "edited_at": meeting.transcript_edited_at,
                }
            )
            updated = (
                await conn.execute(
                    update(transcript_segments)
                    .where(transcript_segments.c.id == line.id)
                    .values(**values)
                    .returning(*_LINE_COLUMNS)
                )
            ).one()
            await _write_aggregate(conn, meeting, scope.subject_user_id, events)
            return _to_line(updated)

    async def save(self, scope: WorkspaceScope, meeting: Meeting) -> None:
        await self._persist(meeting, scope.subject_user_id)

    async def save_from_worker(
        self,
        meeting: Meeting,
        *,
        transcript: Sequence[TranscriptSegment] | None = None,
        action_items: Sequence[ProposedActionItem] | None = None,
    ) -> None:
        await self._persist(meeting, meeting.owner_id, transcript, action_items)

    async def _persist(
        self,
        meeting: Meeting,
        owner_id: UserId,
        transcript: Sequence[TranscriptSegment] | None = None,
        proposed: Sequence[ProposedActionItem] | None = None,
    ) -> None:
        events = meeting.pull_events()
        async with self._db.begin() as conn:
            await _write_aggregate(conn, meeting, owner_id, events)
            if transcript is not None:
                await _replace_transcript(conn, meeting.id, owner_id, transcript)
            if proposed is not None:
                await _replace_proposals(conn, meeting.id, owner_id, proposed)

    async def delete(self, scope: WorkspaceScope, id: MeetingId) -> bool:
        """Row, segments and items (by cascade) and a search-removal event."""
        async with self._db.begin() as conn:
            result = await conn.execute(
                delete(meetings).where(meetings.c.id == id, meetings.c.owner_id == scope.subject_user_id)
            )
            if result.rowcount == 0:
                return False
            await write_outbox(
                conn,
                event_name="meetings.deleted",
                aggregate_type="Meeting",
                aggregate_id=id,
                payload={"meetingId": id, "ownerId": scope.subject_user_id},
            )
            return True


async def _write_aggregate(conn: AsyncConnection, meeting: Meeting, owner_id: UserId, events: Any) -> None:
    """The meeting row and its recorded events, inside the caller's transaction."""
    values: dict[str, Any] = {
        "title": meeting.title,
        "recorded_at": meeting.recorded_at,
        "status": meeting.status,
        "failure_reason": meeting.failure_reason,
        "detected_language": meeting.detected_language,
        "duration_ms": meeting.duration_ms,
        "segment_count": meeting.segment_count,
        "transcribed_at": meeting.transcribed_at,
        "summary": meeting.summary,
        # SQL NULL, not JSON null, as the TypeScript implementation wrote it.
        "key_points": null() if meeting.key_points is None else meeting.key_points,
        "summarised_at": meeting.summarised_at,
        "transcript_edited_at": meeting.transcript_edited_at,
    }
    statement = pg_insert(meetings).values(
        id=meeting.id,
        owner_id=owner_id,
        filename=meeting.filename,
        mime_type=meeting.mime_type,
        size_bytes=meeting.size_bytes,
        storage_key=meeting.storage_key,
        language_hint=meeting.language_hint,
        uploaded_at=meeting.uploaded_at,
        **values,
    )
    await conn.execute(
        statement.on_conflict_do_update(
            index_elements=[meetings.c.id],
            set_={**values, "updated_at": statement.excluded.updated_at},
            where=meetings.c.owner_id == owner_id,
        )
    )
    await write_events(conn, aggregate_type="Meeting", aggregate_id=meeting.id, events=events)


async def _replace_transcript(
    conn: AsyncConnection, meeting_id: MeetingId, owner_id: UserId, transcript: Sequence[TranscriptSegment]
) -> None:
    # Replace, never append: a redelivered job must not double the transcript.
    await conn.execute(delete(transcript_segments).where(transcript_segments.c.meeting_id == meeting_id))
    for start in range(0, len(transcript), SEGMENT_BATCH):
        await conn.execute(
            insert(transcript_segments),
            [
                {
                    "meeting_id": meeting_id,
                    "owner_id": owner_id,
                    "position": start + offset,
                    "start_ms": segment.start_ms,
                    "end_ms": segment.end_ms,
                    "speaker": segment.speaker,
                    "text": segment.text,
                }
                for offset, segment in enumerate(transcript[start : start + SEGMENT_BATCH])
            ],
        )


async def _replace_proposals(
    conn: AsyncConnection, meeting_id: MeetingId, owner_id: UserId, proposed: Sequence[ProposedActionItem]
) -> None:
    """Replace only what is still undecided. A regenerated summary must not
    undo what the uploader already accepted or discarded, nor orphan the tasks
    made from it. Proposals repeating a decided item are dropped, and numbering
    continues after the kept items so positions never collide."""
    decided = (
        await conn.execute(
            select(action_items.c.position, action_items.c.description).where(
                action_items.c.meeting_id == meeting_id, action_items.c.status != "PROPOSED"
            )
        )
    ).all()
    await conn.execute(
        delete(action_items).where(
            action_items.c.meeting_id == meeting_id, action_items.c.status == "PROPOSED"
        )
    )
    known = {row.description.strip().lower() for row in decided}
    fresh = [item for item in proposed if item.description.strip().lower() not in known]
    first_position = max((row.position for row in decided), default=-1) + 1
    if fresh:
        await conn.execute(
            insert(action_items),
            [
                {
                    "id": new_id(),
                    "position": first_position + offset,
                    "meeting_id": meeting_id,
                    "owner_id": owner_id,
                    "description": item.description,
                    "assignee_name": item.assignee_name,
                    "due_hint": item.due_hint,
                    "source_start_ms": item.source_start_ms,
                    "status": "PROPOSED",
                }
                for offset, item in enumerate(fresh)
            ],
        )


class SqlActionItemRepository(ActionItemRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def list_for_meeting(self, scope: WorkspaceScope, meeting_id: MeetingId) -> list[ActionItem] | None:
        async with self._db.connect() as conn:
            meeting = (
                await conn.execute(
                    select(meetings.c.id).where(
                        meetings.c.id == meeting_id, meetings.c.owner_id == scope.subject_user_id
                    )
                )
            ).first()
            if meeting is None:
                return None
            rows = await conn.execute(
                select(action_items)
                .where(
                    action_items.c.meeting_id == meeting_id, action_items.c.owner_id == scope.subject_user_id
                )
                .order_by(action_items.c.position)
            )
            return [to_action_item(row) for row in rows]

    async def find_by_id(
        self, scope: WorkspaceScope, meeting_id: MeetingId, id: ActionItemId
    ) -> ActionItem | None:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(
                    select(action_items).where(
                        action_items.c.id == id,
                        action_items.c.meeting_id == meeting_id,
                        action_items.c.owner_id == scope.subject_user_id,
                    )
                )
            ).first()
        return None if row is None else to_action_item(row)

    async def save(self, scope: WorkspaceScope, item: ActionItem) -> None:
        """Only the decision changes after creation. The resolution event rides
        in the same transaction — the dashboard counts undecided items, and a
        count that can disagree with the rows is wrong."""
        item.pull_events()
        async with self._db.begin() as conn:
            await conn.execute(
                update(action_items)
                .where(action_items.c.id == item.id, action_items.c.owner_id == scope.subject_user_id)
                .values(status=item.status, task_id=item.task_id, resolved_at=item.resolved_at)
            )
            await write_outbox(
                conn,
                event_name="meetings.action_item_resolved",
                aggregate_type="Meeting",
                aggregate_id=item.meeting_id,
                payload={
                    "meetingId": item.meeting_id,
                    "actionItemId": item.id,
                    "ownerId": scope.subject_user_id,
                },
            )
