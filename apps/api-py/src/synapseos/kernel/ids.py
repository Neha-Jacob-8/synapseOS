"""Typed identifiers.

`NewType` gives the same protection the TypeScript brands did: a `TaskId`
cannot be passed where a `UserId` is expected without mypy objecting, at no
runtime cost. All are UUID strings, as stored.
"""

from __future__ import annotations

import uuid
from typing import NewType

UserId = NewType("UserId", str)
TaskId = NewType("TaskId", str)
DocumentId = NewType("DocumentId", str)
MeetingId = NewType("MeetingId", str)
ActionItemId = NewType("ActionItemId", str)


def is_uuid(value: str) -> bool:
    try:
        uuid.UUID(value)
    except (ValueError, AttributeError, TypeError):
        return False
    return True


def new_id() -> str:
    return str(uuid.uuid4())
