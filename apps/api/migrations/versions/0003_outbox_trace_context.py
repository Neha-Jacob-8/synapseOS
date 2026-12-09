"""Trace context on outbox events, so a worker's spans join the request's trace.

Revision ID: 0003_outbox_trace_context
Revises: 0002_task_reassigned_audit
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0003_outbox_trace_context"
down_revision: str | None = "0002_task_reassigned_audit"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Nullable with no default: a metadata-only change, instant on a large table.
    op.execute("ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS trace_context jsonb")


def downgrade() -> None:
    op.execute("ALTER TABLE outbox_events DROP COLUMN IF EXISTS trace_context")
