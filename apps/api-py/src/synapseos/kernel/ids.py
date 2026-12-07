"""Typed identifiers.

`NewType` gives the same protection the TypeScript brands did: a `TaskId`
cannot be passed where a `UserId` is expected without mypy objecting, at no
runtime cost. All are UUID strings, as stored.
"""

from __future__ import annotations

import re
import uuid
from typing import NewType

UserId = NewType("UserId", str)
TaskId = NewType("TaskId", str)
DocumentId = NewType("DocumentId", str)
MeetingId = NewType("MeetingId", str)
ActionItemId = NewType("ActionItemId", str)
ConversationId = NewType("ConversationId", str)
AuditEntryId = NewType("AuditEntryId", str)


# The TypeScript implementation's exact pattern: canonical hyphenated form,
# version 1-8, RFC 4122 variant. `uuid.UUID()` alone also accepts braces,
# URNs and bare hex, which the API has always rejected with a 400.
_UUID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE
)


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and _UUID.fullmatch(value) is not None


def new_id() -> str:
    return str(uuid.uuid4())
