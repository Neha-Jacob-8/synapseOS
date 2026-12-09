"""Postgres persistence for identities, credentials and sessions."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from typing import Any

from sqlalchemy import insert, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.db import is_unique_violation
from synapseos.infra.schema import identities, password_credentials, sessions
from synapseos.kernel import ConflictError, Role, SubjectDirectory, UserId
from synapseos.modules.identity.application.ports import (
    IdentityRepository,
    PasswordCredentialRepository,
    SessionRepository,
)
from synapseos.modules.identity.domain import Email, Identity, PasswordCredential, Session


def _identity(row: Any) -> Identity:
    return Identity(
        id=UserId(row.id),
        email=Email(row.email),
        display_name=row.display_name,
        role=row.role,
        status=row.status,
        created_by_id=None if row.created_by_id is None else UserId(row.created_by_id),
        deactivated_at=row.deactivated_at,
        created_at=row.created_at,
    )


def _credential(row: Any) -> PasswordCredential:
    return PasswordCredential(
        identity_id=UserId(row.identity_id),
        hash=row.hash,
        must_change_password=row.must_change_password,
        temporary_expires_at=row.temporary_expires_at,
        password_changed_at=row.password_changed_at,
    )


def _session(row: Any) -> Session:
    return Session(
        id=row.id,
        identity_id=UserId(row.identity_id),
        refresh_token_hash=row.refresh_token_hash,
        family_id=row.family_id,
        issued_at=row.issued_at,
        expires_at=row.expires_at,
        rotated_at=row.rotated_at,
        revoked_at=row.revoked_at,
    )


def _credential_values(credential: PasswordCredential) -> dict[str, Any]:
    return {
        "hash": credential.hash,
        "must_change_password": credential.must_change_password,
        "temporary_expires_at": credential.temporary_expires_at,
        "password_changed_at": credential.password_changed_at,
    }


class SqlIdentityRepository(IdentityRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def _one(self, *where: Any) -> Identity | None:
        async with self._db.connect() as conn:
            row = (await conn.execute(select(identities).where(*where))).first()
        return None if row is None else _identity(row)

    async def find_by_id(self, id: UserId) -> Identity | None:
        return await self._one(identities.c.id == id)

    async def find_by_email(self, email: Email) -> Identity | None:
        return await self._one(identities.c.email == email.value)

    async def list_by_roles(self, roles: Sequence[Role]) -> list[Identity]:
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(identities)
                .where(identities.c.role.in_(list(roles)))
                # Enum order: PENDING, ACTIVE, DEACTIVATED.
                .order_by(identities.c.status, identities.c.display_name)
            )
        return [_identity(row) for row in rows]

    async def create_with_credential(self, identity: Identity, credential: PasswordCredential) -> None:
        try:
            async with self._db.begin() as conn:
                await conn.execute(
                    insert(identities).values(
                        id=identity.id,
                        email=identity.email.value,
                        display_name=identity.display_name,
                        role=identity.role,
                        status=identity.status,
                        created_by_id=identity.created_by_id,
                        created_at=identity.created_at,
                    )
                )
                await conn.execute(
                    insert(password_credentials).values(
                        identity_id=credential.identity_id, **_credential_values(credential)
                    )
                )
        except IntegrityError as error:
            # Two concurrent creates both passed the existence check.
            if is_unique_violation(error):
                raise ConflictError(
                    "An account with that email already exists", "identity.email_taken"
                ) from None
            raise

    async def save(self, identity: Identity) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                update(identities)
                .where(identities.c.id == identity.id)
                .values(
                    display_name=identity.display_name,
                    status=identity.status,
                    deactivated_at=identity.deactivated_at,
                )
            )


class SqlPasswordCredentialRepository(PasswordCredentialRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def find_by_identity_id(self, identity_id: UserId) -> PasswordCredential | None:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(
                    select(password_credentials).where(password_credentials.c.identity_id == identity_id)
                )
            ).first()
        return None if row is None else _credential(row)

    async def save(self, credential: PasswordCredential) -> None:
        values = _credential_values(credential)
        statement = pg_insert(password_credentials).values(identity_id=credential.identity_id, **values)
        async with self._db.begin() as conn:
            await conn.execute(
                statement.on_conflict_do_update(
                    index_elements=[password_credentials.c.identity_id],
                    set_={**values, "updated_at": statement.excluded.updated_at},
                )
            )


class SqlSubjectDirectory(SubjectDirectory):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def active_role_of(self, user_id: UserId) -> Role | None:
        async with self._db.connect() as conn:
            role: Role | None = (
                await conn.execute(
                    select(identities.c.role).where(
                        identities.c.id == user_id, identities.c.status == "ACTIVE"
                    )
                )
            ).scalar_one_or_none()
        return role


class SqlSessionRepository(SessionRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def find_by_refresh_token_hash(self, hash: str) -> Session | None:
        async with self._db.connect() as conn:
            row = (await conn.execute(select(sessions).where(sessions.c.refresh_token_hash == hash))).first()
        return None if row is None else _session(row)

    @staticmethod
    def _insert_values(session: Session) -> dict[str, Any]:
        return {
            "id": session.id,
            "identity_id": session.identity_id,
            "refresh_token_hash": session.refresh_token_hash,
            "family_id": session.family_id,
            "issued_at": session.issued_at,
            "expires_at": session.expires_at,
        }

    async def create(self, session: Session) -> None:
        async with self._db.begin() as conn:
            await conn.execute(insert(sessions).values(**self._insert_values(session)))

    async def rotate(self, retired: Session, successor: Session) -> None:
        async with self._db.begin() as conn:
            # Conditional on still being live: two concurrent refreshes with the
            # same token must not both succeed.
            result = await conn.execute(
                update(sessions)
                .where(
                    sessions.c.id == retired.id,
                    sessions.c.rotated_at.is_(None),
                    sessions.c.revoked_at.is_(None),
                )
                .values(rotated_at=retired.rotated_at)
            )
            if result.rowcount != 1:
                raise RuntimeError(f"Session {retired.id} was already rotated or revoked")
            await conn.execute(insert(sessions).values(**self._insert_values(successor)))

    async def replace_unused_successors(self, retired: Session, replacement: Session, now: datetime) -> bool:
        async with self._db.begin() as conn:
            # Lock the family: two concurrent retries must not both see the
            # same live successor and leave two live tokens behind.
            family = (
                await conn.execute(
                    select(sessions.c.id, sessions.c.issued_at, sessions.c.rotated_at, sessions.c.revoked_at)
                    .where(sessions.c.family_id == retired.family_id)
                    .with_for_update()
                )
            ).all()
            current = next((row for row in family if row.id == retired.id), None)
            if current is None or current.revoked_at is not None or current.rotated_at is None:
                return False
            since = current.rotated_at
            later = [row for row in family if row.issued_at >= since and row.id != retired.id]
            # A successor that was itself rotated was used: someone holds it.
            if any(row.rotated_at is not None for row in later):
                return False
            live = [row.id for row in later if row.revoked_at is None]
            if not live:
                return False  # logged out, or revoked for another reason
            await conn.execute(update(sessions).where(sessions.c.id.in_(live)).values(revoked_at=now))
            await conn.execute(insert(sessions).values(**self._insert_values(replacement)))
            return True

    async def _revoke_where(self, now: datetime, *where: Any) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                update(sessions).where(*where, sessions.c.revoked_at.is_(None)).values(revoked_at=now)
            )

    async def revoke_family(self, family_id: str, now: datetime) -> None:
        await self._revoke_where(now, sessions.c.family_id == family_id)

    async def revoke_all_for_identity(self, identity_id: UserId, now: datetime) -> None:
        await self._revoke_where(now, sessions.c.identity_id == identity_id)
