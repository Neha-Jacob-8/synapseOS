from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from synapseos.kernel import ConflictError, TaskId, UserId, ValidationError
from synapseos.modules.tasks.domain import Task

NOW = datetime(2026, 3, 1, 9, 0, tzinfo=UTC)
OWNER = UserId("00000000-0000-4000-8000-000000000001")


def new_task(**kwargs: object) -> Task:
    return Task.create(id=TaskId("00000000-0000-4000-8000-0000000000aa"), owner_id=OWNER, now=NOW, **kwargs)  # type: ignore[arg-type]


def test_creation_normalises_and_records_one_event() -> None:
    task = new_task(title="  Write it  ", description="   ")
    assert task.title == "Write it"
    assert task.description is None
    [event] = task.pull_events()
    assert event.payload() == {
        "eventName": "tasks.created",
        "correlationId": None,
        "occurredAt": "2026-03-01T09:00:00.000Z",
        "taskId": task.id,
        "ownerId": OWNER,
        "title": "Write it",
    }


@pytest.mark.parametrize(
    ("start", "target"), [("TODO", "TODO"), ("CANCELLED", "DONE"), ("CANCELLED", "IN_PROGRESS")]
)
def test_refuses_illegal_or_no_op_transitions(start: str, target: str) -> None:
    task = new_task(title="t")
    if start == "CANCELLED":
        task.transition_to("CANCELLED", NOW)
    with pytest.raises(ConflictError):
        task.transition_to(target, NOW)  # type: ignore[arg-type]


def test_completion_stamps_and_reopening_clears() -> None:
    task = new_task(title="t")
    task.pull_events()
    later = NOW + timedelta(hours=1)
    task.transition_to("DONE", later)
    assert task.completed_at == later
    assert [event.event_name for event in task.pull_events()] == ["tasks.completed"]
    task.transition_to("TODO", later)
    assert task.completed_at is None
    assert [event.event_name for event in task.pull_events()] == ["tasks.changed"]


def test_several_edits_in_one_save_emit_one_event() -> None:
    task = new_task(title="t")
    task.pull_events()
    task.rename("u", NOW)
    task.prioritise("HIGH", NOW)
    task.schedule(NOW, NOW)
    assert len(task.pull_events()) == 1


def test_overdue_means_open_and_past_due() -> None:
    task = new_task(title="t", due_at=NOW - timedelta(days=1))
    assert task.is_overdue(NOW)
    task.transition_to("DONE", NOW)
    assert not task.is_overdue(NOW)


@pytest.mark.parametrize("title", ["", "   ", "x" * 201])
def test_title_rules(title: str) -> None:
    with pytest.raises(ValidationError):
        new_task(title=title)


def test_reassignment_is_the_one_way_the_owner_changes_and_names_both_owners() -> None:
    task = new_task(title="t")
    task.pull_events()
    hr = UserId("00000000-0000-4000-8000-0000000000f0")
    other = UserId("00000000-0000-4000-8000-000000000002")
    later = NOW + timedelta(hours=1)
    assert task.reassign(other, by=hr, now=later) == OWNER
    assert (task.owner_id, task.updated_at) == (other, later)
    [event] = task.pull_events()
    assert event.payload() == {
        "eventName": "tasks.reassigned",
        "correlationId": None,
        "occurredAt": "2026-03-01T10:00:00.000Z",
        "taskId": task.id,
        "ownerId": other,
        "previousOwnerId": OWNER,
        "reassignedBy": hr,
    }
    with pytest.raises(ConflictError):
        task.reassign(other, by=hr, now=later)
