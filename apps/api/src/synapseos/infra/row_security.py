"""Who the database connection acts for — the application half of row-level
security (migration 0004).

Every connection taken from the pool is stamped from the current context:

- inside an authorized request: `synapseos.subject` = the scope's subject;
- inside a background worker: `synapseos.system` = on;
- anywhere else: neither, and the workspace tables return no rows.

Both settings are written on EVERY checkout, so a pooled connection never
carries the previous user's subject into the next request.
"""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from typing import Any

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.kernel import UserId


@dataclass(frozen=True, slots=True)
class RowAccess:
    subject: UserId | None = None
    system: bool = False


_access: ContextVar[RowAccess | None] = ContextVar("row_access", default=None)


def bind_subject(subject: UserId) -> None:
    """For the rest of this request (its task), connections act for `subject`.
    Called once, by the guard, when it has authorized the workspace scope."""
    _access.set(RowAccess(subject=subject))


@contextmanager
def as_system() -> Iterator[None]:
    """Work that legitimately spans users: job handlers, periodic tasks,
    test fixtures. Never wrapped around a request."""
    token = _access.set(RowAccess(system=True))
    try:
        yield
    finally:
        _access.reset(token)


@contextmanager
def as_subject(subject: UserId) -> Iterator[None]:
    token = _access.set(RowAccess(subject=subject))
    try:
        yield
    finally:
        _access.reset(token)


def clear_row_access() -> None:
    """No access at all: the state every request starts in."""
    _access.set(None)


def current_row_access() -> RowAccess | None:
    return _access.get()


_STAMP = "SELECT set_config('synapseos.subject', $1, false), set_config('synapseos.system', $2, false)"


def install_row_security(engine: AsyncEngine) -> None:
    @event.listens_for(engine.sync_engine, "checkout")
    def _stamp(dbapi_connection: Any, _record: Any, _proxy: Any) -> None:
        access = _access.get() or RowAccess()
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute(_STAMP, (access.subject or "", "on" if access.system else ""))
        finally:
            cursor.close()
