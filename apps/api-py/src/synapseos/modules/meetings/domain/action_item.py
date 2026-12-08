"""Follow-up work the model found in a meeting, awaiting the uploader.

Accepting creates a task; the item does not BECOME one. It survives the task
being deleted (still ACCEPTED, `task_id` now None), and an edit made while
accepting changes the task, not this record (§1.3 invariant 3).

`assignee_name` is shown, never acted on: the task is always the uploader's
(§1.3 invariant 2). Otherwise anyone uploading a recording could write into a
colleague's workspace.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime
from typing import Final, Literal, get_args

from synapseos.kernel import ActionItemId, AggregateRoot, ConflictError, MeetingId, TaskId, UserId
from synapseos.modules.meetings.domain.transcript import collapse

ActionItemStatus = Literal["PROPOSED", "ACCEPTED", "DISCARDED"]
ACTION_ITEM_STATUSES: Final[tuple[ActionItemStatus, ...]] = get_args(ActionItemStatus)

MAX_ACTION_ITEM_LENGTH: Final = 1_000
MAX_ASSIGNEE_LENGTH: Final = 120
MAX_DUE_HINT_LENGTH: Final = 120


@dataclass(frozen=True, slots=True)
class ProposedActionItem:
    description: str
    assignee_name: str | None
    due_hint: str | None
    source_start_ms: float | None


def _already_accepted(message: str) -> ConflictError:
    return ConflictError(message, "meetings.action_item_already_accepted")


class ActionItem(AggregateRoot):
    def __init__(
        self,
        *,
        id: ActionItemId,
        meeting_id: MeetingId,
        owner_id: UserId,
        position: int,
        description: str,
        assignee_name: str | None,
        due_hint: str | None,
        source_start_ms: int | None,
        status: ActionItemStatus,
        task_id: TaskId | None,
        created_at: datetime,
        resolved_at: datetime | None,
    ) -> None:
        super().__init__()
        self.id = id
        self.meeting_id = meeting_id
        self.owner_id = owner_id
        self.position = position
        self.description = description
        self.assignee_name = assignee_name
        self.due_hint = due_hint
        self.source_start_ms = source_start_ms
        self._status: ActionItemStatus = status
        self._task_id = task_id
        self.created_at = created_at
        self._resolved_at = resolved_at

    @property
    def status(self) -> ActionItemStatus:
        return self._status

    @property
    def task_id(self) -> TaskId | None:
        return self._task_id

    @property
    def resolved_at(self) -> datetime | None:
        return self._resolved_at

    def ensure_acceptable(self) -> None:
        """A discarded item can still be accepted — people change their minds.
        An accepted one cannot: that would be a second task for the same work."""
        if self._status == "ACCEPTED":
            raise _already_accepted("This action item was already accepted")

    def accept(self, task_id: TaskId, now: datetime) -> None:
        self.ensure_acceptable()
        self._status = "ACCEPTED"
        self._task_id = task_id
        self._resolved_at = now

    def discard(self, now: datetime) -> None:
        if self._status == "ACCEPTED":
            raise _already_accepted("An accepted action item cannot be discarded; delete its task instead")
        self._status = "DISCARDED"
        self._resolved_at = now


def _clean(value: str | None, limit: int) -> str | None:
    if value is None:
        return None
    return collapse(value)[:limit] or None


def normalise_proposed_items(
    items: Sequence[ProposedActionItem], duration_ms: int | None
) -> list[ProposedActionItem]:
    """The model's output is untrusted: lengths capped to the columns, blanks
    and exact duplicates dropped, a timestamp kept only if plausible."""
    seen: set[str] = set()
    result: list[ProposedActionItem] = []
    for item in items:
        description = collapse(item.description)[:MAX_ACTION_ITEM_LENGTH]
        if not description or description.lower() in seen:
            continue
        seen.add(description.lower())
        start = item.source_start_ms
        valid = (
            start is not None
            and math.isfinite(start)
            and start >= 0
            and (duration_ms is None or start <= duration_ms)
        )
        result.append(
            ProposedActionItem(
                description=description,
                assignee_name=_clean(item.assignee_name, MAX_ASSIGNEE_LENGTH),
                due_hint=_clean(item.due_hint, MAX_DUE_HINT_LENGTH),
                source_start_ms=math.floor(start + 0.5) if valid and start is not None else None,
            )
        )
    return result
