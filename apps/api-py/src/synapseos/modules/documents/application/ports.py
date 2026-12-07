from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass

from synapseos.kernel import DocumentId, UserId, WorkspaceScope
from synapseos.modules.documents.domain import Document, DocumentStatus


@dataclass(frozen=True, slots=True)
class DocumentQuery:
    limit: int
    offset: int
    status: Sequence[DocumentStatus] | None = None
    search: str | None = None


@dataclass(frozen=True, slots=True)
class DocumentPage:
    items: list[Document]
    total: int


class DocumentRepository(ABC):
    """Scope-first, exactly as the task repository is (§3.1)."""

    @abstractmethod
    async def find_by_id(self, scope: WorkspaceScope, id: DocumentId) -> Document | None: ...

    @abstractmethod
    async def search(self, scope: WorkspaceScope, query: DocumentQuery) -> DocumentPage: ...

    @abstractmethod
    async def save(self, scope: WorkspaceScope, document: Document) -> None: ...

    @abstractmethod
    async def delete(self, scope: WorkspaceScope, id: DocumentId) -> bool: ...

    @abstractmethod
    async def find_for_worker(self, id: DocumentId, owner_id: UserId) -> Document | None:
        """A job has no request and so no guard-issued scope; the owner comes
        from the job payload and the predicate is still (id, owner)."""

    @abstractmethod
    async def save_from_worker(self, document: Document) -> None: ...


class ExtractionFailed(Exception):  # noqa: N818 — the name the pipeline has always used
    def __init__(self, message: str, *, retryable: bool) -> None:
        super().__init__(message)
        self.message = message
        # False for an encrypted PDF or a scan with no text: retrying cannot
        # help, and backing off only delays telling the user.
        self.retryable = retryable


class ContentExtractor(ABC):
    @abstractmethod
    def supports(self, mime_type: str) -> bool: ...

    @abstractmethod
    async def extract(self, data: bytes, mime_type: str) -> str:
        """Raises `ExtractionFailed` for anything to surface to the user."""


@dataclass(frozen=True, slots=True)
class DocumentSummary:
    summary: str
    key_points: list[str]


class DocumentSummariser(ABC):
    @property
    @abstractmethod
    def is_available(self) -> bool:
        """False when no model is configured — a supported state, not a boot failure."""

    @abstractmethod
    async def summarise(self, *, filename: str, text: str) -> DocumentSummary: ...
