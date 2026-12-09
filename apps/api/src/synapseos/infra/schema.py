"""The database schema, as SQLAlchemy Core tables.

A description of what the migrations created — NOT the source of truth for
it (Alembic is; these are never used to emit DDL). Only infrastructure layers
import this module.

`updated_at` columns have no database default: Prisma maintained them
client-side, so these definitions do the same via `default`/`onupdate`.
Search's `tsv` and `embedding` columns are deliberately absent; they are
generated or written by raw SQL in the search adapter.
"""

from __future__ import annotations

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import ENUM, JSONB, UUID

from synapseos.kernel import utc_now

metadata = MetaData()


def _enum(name: str, *values: str) -> ENUM:
    return ENUM(*values, name=name, create_type=False)


def _uuid() -> UUID[str]:
    return UUID(as_uuid=False)


def _ts() -> DateTime:
    return DateTime(timezone=True)


def _created(name: str = "created_at") -> Column[object]:
    return Column(name, _ts(), nullable=False, default=utc_now, server_default=func.now())


def _updated() -> Column[object]:
    return Column("updated_at", _ts(), nullable=False, default=utc_now, onupdate=utc_now)


role = _enum("role", "ADMIN", "HR", "EMPLOYEE")
account_status = _enum("account_status", "PENDING", "ACTIVE", "DEACTIVATED")
audit_action = _enum(
    "audit_action",
    "WORKSPACE_ELEVATED_ACCESS",
    "ACCOUNT_CREATED",
    "ACCOUNT_ACTIVATED",
    "ACCOUNT_DEACTIVATED",
    "CREDENTIAL_RESET",
    "PASSWORD_CHANGED",
    "SESSION_REUSE_DETECTED",
    "TASK_REASSIGNED",
)
task_status = _enum("task_status", "TODO", "IN_PROGRESS", "DONE", "CANCELLED")
task_priority = _enum("task_priority", "LOW", "MEDIUM", "HIGH", "URGENT")
document_status = _enum(
    "document_status",
    "AWAITING_UPLOAD",
    "EXTRACTING",
    "SUMMARISING",
    "READY",
    "FAILED_EXTRACTION",
    "FAILED_SUMMARY",
)
meeting_status = _enum(
    "meeting_status",
    "AWAITING_UPLOAD",
    "TRANSCRIBING",
    "SUMMARISING",
    "READY",
    "FAILED_TRANSCRIPTION",
    "FAILED_SUMMARY",
)
action_item_status = _enum("action_item_status", "PROPOSED", "ACCEPTED", "DISCARDED")
search_entity_type = _enum("search_entity_type", "TASK", "DOCUMENT", "MEETING")
assistant_role = _enum("assistant_role", "USER", "ASSISTANT")
pending_action_status = _enum("pending_action_status", "PENDING", "CONFIRMED", "CANCELLED", "FAILED")


outbox_events = Table(
    "outbox_events",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("event_name", String(128), nullable=False),
    Column("aggregate_type", String(64), nullable=False),
    Column("aggregate_id", _uuid(), nullable=False),
    Column("payload", JSONB, nullable=False),
    Column("correlation_id", String(64)),
    # W3C trace context of the request that wrote the event (tracing on only).
    Column("trace_context", JSONB),
    Column("published_at", _ts()),
    Column("attempts", Integer, nullable=False, server_default="0"),
    Column("last_error", Text),
    _created("occurred_at"),
)

identities = Table(
    "identities",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("email", String(320), nullable=False, unique=True),
    Column("display_name", String(120), nullable=False),
    Column("role", role, nullable=False),
    Column("status", account_status, nullable=False),
    Column("created_by_id", _uuid()),
    Column("deactivated_at", _ts()),
    _created(),
    _updated(),
)

password_credentials = Table(
    "password_credentials",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("identity_id", _uuid(), nullable=False, unique=True),
    Column("hash", Text, nullable=False),
    Column("must_change_password", Boolean, nullable=False),
    Column("temporary_expires_at", _ts()),
    Column("password_changed_at", _ts(), nullable=False),
    _created(),
    _updated(),
)

sessions = Table(
    "sessions",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("identity_id", _uuid(), nullable=False),
    Column("refresh_token_hash", String(64), nullable=False, unique=True),
    Column("family_id", _uuid(), nullable=False),
    Column("issued_at", _ts(), nullable=False),
    Column("expires_at", _ts(), nullable=False),
    Column("rotated_at", _ts()),
    Column("revoked_at", _ts()),
    Column("user_agent", String(400)),
    Column("ip_address", String(45)),
)

audit_entries = Table(
    "audit_entries",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("action", audit_action, nullable=False),
    Column("actor_user_id", _uuid(), nullable=False),
    Column("subject_user_id", _uuid()),
    Column("justification", String(1000)),
    Column("correlation_id", String(64)),
    Column("metadata", JSONB),
    _created("occurred_at"),
)

tasks = Table(
    "tasks",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("owner_id", _uuid(), nullable=False),
    Column("title", String(200), nullable=False),
    Column("description", Text),
    Column("status", task_status, nullable=False),
    Column("priority", task_priority, nullable=False),
    Column("due_at", _ts()),
    Column("completed_at", _ts()),
    Column("created_from_action_item_id", _uuid(), unique=True),
    _created(),
    _updated(),
)

documents = Table(
    "documents",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("owner_id", _uuid(), nullable=False),
    Column("filename", String(400), nullable=False),
    Column("mime_type", String(160), nullable=False),
    Column("size_bytes", Integer, nullable=False),
    Column("storage_key", String(512), nullable=False, unique=True),
    Column("content_hash", String(64)),
    Column("status", document_status, nullable=False),
    Column("failure_reason", Text),
    Column("extracted_text", Text),
    Column("word_count", Integer),
    Column("summary", Text),
    Column("key_points", JSONB),
    _created("uploaded_at"),
    Column("ready_at", _ts()),
    _updated(),
)

meetings = Table(
    "meetings",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("owner_id", _uuid(), nullable=False),
    Column("title", String(200), nullable=False),
    Column("recorded_at", _ts()),
    Column("filename", String(400), nullable=False),
    Column("mime_type", String(160), nullable=False),
    Column("size_bytes", Integer, nullable=False),
    Column("storage_key", String(512), nullable=False, unique=True),
    Column("language_hint", String(8)),
    Column("status", meeting_status, nullable=False),
    Column("failure_reason", Text),
    Column("detected_language", String(32)),
    Column("duration_ms", Integer),
    Column("segment_count", Integer),
    Column("summary", Text),
    Column("key_points", JSONB),
    _created("uploaded_at"),
    Column("transcribed_at", _ts()),
    Column("summarised_at", _ts()),
    Column("transcript_edited_at", _ts()),
    _updated(),
)

transcript_segments = Table(
    "transcript_segments",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("meeting_id", _uuid(), nullable=False),
    Column("owner_id", _uuid(), nullable=False),
    Column("position", Integer, nullable=False),
    Column("start_ms", Integer, nullable=False),
    Column("end_ms", Integer, nullable=False),
    Column("speaker", String(64)),
    Column("text", Text, nullable=False),
    Column("original_text", Text),
    Column("edited_at", _ts()),
)

action_items = Table(
    "action_items",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("meeting_id", _uuid(), nullable=False),
    Column("owner_id", _uuid(), nullable=False),
    Column("position", Integer, nullable=False),
    Column("description", Text, nullable=False),
    Column("assignee_name", String(120)),
    Column("due_hint", String(120)),
    Column("source_start_ms", Integer),
    Column("status", action_item_status, nullable=False),
    Column("task_id", _uuid(), unique=True),
    _created(),
    Column("resolved_at", _ts()),
)

search_index_entries = Table(
    "search_index_entries",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("owner_id", _uuid(), nullable=False),
    Column("entity_type", search_entity_type, nullable=False),
    Column("entity_id", _uuid(), nullable=False),
    Column("title", String(400), nullable=False),
    Column("content", Text, nullable=False),
    Column("embedded_at", _ts()),
    Column("source_updated_at", _ts(), nullable=False),
    _created("indexed_at"),
)

assistant_conversations = Table(
    "assistant_conversations",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("actor_id", _uuid(), nullable=False),
    Column("subject_user_id", _uuid(), nullable=False),
    Column("title", String(200), nullable=False),
    _created(),
    _updated(),
)

assistant_messages = Table(
    "assistant_messages",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("conversation_id", _uuid(), nullable=False),
    Column("role", assistant_role, nullable=False),
    Column("content", Text, nullable=False),
    Column("citations", JSONB, nullable=False, server_default="[]"),
    Column("delegations", JSONB, nullable=False, server_default="[]"),
    _created(),
)

assistant_pending_actions = Table(
    "assistant_pending_actions",
    metadata,
    Column("id", _uuid(), primary_key=True),
    Column("conversation_id", _uuid(), nullable=False),
    Column("kind", String(40), nullable=False),
    Column("summary", Text, nullable=False),
    Column("args", JSONB, nullable=False),
    Column("status", pending_action_status, nullable=False, server_default="PENDING"),
    Column("result", JSONB),
    _created(),
    Column("resolved_at", _ts()),
)

assistant_usage = Table(
    "assistant_usage",
    metadata,
    Column("id", _uuid(), primary_key=True, server_default=func.gen_random_uuid()),
    Column("actor_id", _uuid(), nullable=False),
    Column("conversation_id", _uuid()),
    Column("agent", String(20), nullable=False),
    Column("ok", Boolean, nullable=False),
    Column("prompt_tokens", Integer, nullable=False),
    Column("completion_tokens", Integer, nullable=False),
    Column("cached_tokens", Integer, nullable=False),
    Column("duration_ms", Integer, nullable=False),
    Column("delegations", Integer, nullable=False, server_default="0"),
    _created(),
)

dashboard_snapshots = Table(
    "dashboard_snapshots",
    metadata,
    Column("owner_id", _uuid(), primary_key=True),
    Column("data", JSONB, nullable=False),
    Column("tasks_version", String(64), nullable=False),
    Column("recommendations", JSONB),
    Column("recommendations_version", String(64)),
    Column("recommendations_generated_at", _ts()),
    Column("refreshed_at", _ts(), nullable=False),
)
