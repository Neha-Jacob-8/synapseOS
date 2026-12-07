from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.kernel import AuditTrail
from synapseos.modules.audit.application.ports import AuditQuery
from synapseos.modules.audit.infrastructure.sql_audit import SqlAuditQuery, SqlAuditTrail


@dataclass(frozen=True, slots=True)
class AuditServices:
    trail: AuditTrail
    query: AuditQuery


def build_audit(db: AsyncEngine) -> AuditServices:
    return AuditServices(trail=SqlAuditTrail(db), query=SqlAuditQuery(db))
