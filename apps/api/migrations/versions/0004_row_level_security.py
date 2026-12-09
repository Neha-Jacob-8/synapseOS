"""Row-level security on every workspace table — the backstop under the
repositories' owner predicates (§1.2, IMPLEMENTATION_PLAN Phase 10).

Each connection the API checks out of its pool is stamped with who it acts
for: `synapseos.subject` (the authorized workspace subject of the request) or
`synapseos.system = on` (background workers that legitimately span users).
A connection stamped with neither sees no workspace rows at all, so a query
that forgets its owner predicate returns nothing rather than everything.

FORCE makes the policies bind the table owner too. They do not bind a
SUPERUSER or a BYPASSRLS role: the API must connect as an ordinary role for
this to have any effect (see docs/runbooks/deployment.md). Migrations and
backups run as the owner or a superuser, which is what they need.

Revision ID: 0004_row_level_security
Revises: 0003_outbox_trace_context
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0004_row_level_security"
down_revision: str | None = "0003_outbox_trace_context"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Tables whose rows belong to one workspace, and the column that says whose.
OWNED = {
    "tasks": "owner_id",
    "documents": "owner_id",
    "meetings": "owner_id",
    "transcript_segments": "owner_id",
    "action_items": "owner_id",
    "search_index_entries": "owner_id",
    "dashboard_snapshots": "owner_id",
    "assistant_conversations": "subject_user_id",
}
# Rows reached through a conversation inherit its isolation: the subquery is
# itself filtered by the conversations policy.
THROUGH_CONVERSATION = ("assistant_messages", "assistant_pending_actions")


def upgrade() -> None:
    op.execute(
        """
        CREATE OR REPLACE FUNCTION synapseos_rls_subject() RETURNS uuid
        LANGUAGE sql STABLE PARALLEL SAFE
        AS $$ SELECT NULLIF(current_setting('synapseos.subject', true), '')::uuid $$
        """
    )
    op.execute(
        """
        CREATE OR REPLACE FUNCTION synapseos_rls_system() RETURNS boolean
        LANGUAGE sql STABLE PARALLEL SAFE
        AS $$ SELECT coalesce(current_setting('synapseos.system', true), '') = 'on' $$
        """
    )
    for table, column in OWNED.items():
        rule = f"synapseos_rls_system() OR {column} = synapseos_rls_subject()"
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY workspace_isolation ON {table} USING ({rule}) WITH CHECK ({rule})")
    for table in THROUGH_CONVERSATION:
        # Table names come from the constants above, never from input.
        parent = f"SELECT 1 FROM assistant_conversations c WHERE c.id = {table}.conversation_id"  # noqa: S608
        rule = f"synapseos_rls_system() OR EXISTS ({parent})"
        op.execute(f"ALTER TABLE {table} ENABLE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} FORCE ROW LEVEL SECURITY")
        op.execute(f"CREATE POLICY workspace_isolation ON {table} USING ({rule}) WITH CHECK ({rule})")


def downgrade() -> None:
    for table in (*OWNED, *THROUGH_CONVERSATION):
        op.execute(f"DROP POLICY IF EXISTS workspace_isolation ON {table}")
        op.execute(f"ALTER TABLE {table} NO FORCE ROW LEVEL SECURITY")
        op.execute(f"ALTER TABLE {table} DISABLE ROW LEVEL SECURITY")
    op.execute("DROP FUNCTION IF EXISTS synapseos_rls_system()")
    op.execute("DROP FUNCTION IF EXISTS synapseos_rls_subject()")
