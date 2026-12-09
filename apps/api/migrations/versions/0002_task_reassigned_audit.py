"""Audit action for task reassignment.

Revision ID: 0002_task_reassigned_audit
Revises: 0001_baseline
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0002_task_reassigned_audit"
down_revision: str | None = "0001_baseline"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute("ALTER TYPE audit_action ADD VALUE IF NOT EXISTS 'TASK_REASSIGNED'")


def downgrade() -> None:
    # Postgres cannot drop a value from an enum, and audit entries using it
    # must not be deleted to make that possible. The value stays.
    pass
