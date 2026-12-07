"""Baseline: the schema as the TypeScript implementation's Prisma migrations
left it (identity, tasks, documents, search, meetings, assistant, dashboard,
transcript corrections).

The ten Prisma migration files are replayed verbatim, in order, from
migrations/baseline/ — including the raw SQL Prisma cannot express (the
tsvector column and its GIN index, the pgvector column and its HNSW index).
Replaying them rather than re-describing the schema guarantees a fresh
database is byte-for-byte the schema that is in production.

An existing database already migrated by Prisma is NOT re-run: mark it with
`alembic stamp 0001_baseline`.

Revision ID: 0001_baseline
"""

from collections.abc import Sequence
from pathlib import Path

from alembic import op
from sqlalchemy.util import await_only

revision: str = "0001_baseline"
down_revision: str | None = None
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

BASELINE = Path(__file__).resolve().parent.parent / "baseline"


def upgrade() -> None:
    # Each file holds many statements. asyncpg runs a multi-statement script
    # only through its simple-query path, so it gets the raw connection rather
    # than SQLAlchemy's prepared-statement execute.
    raw = op.get_bind().connection.dbapi_connection.driver_connection  # type: ignore[union-attr]
    for script in sorted(BASELINE.glob("*.sql")):
        await_only(raw.execute(script.read_text()))


def downgrade() -> None:
    raise NotImplementedError("The baseline is not reversible; restore from a backup instead.")
