from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.infra.jobs import JobQueues, Worker
from synapseos.infra.malware import ClamdScanner
from synapseos.infra.outbox_relay import DOCUMENT_INGESTION
from synapseos.kernel import Clock, FileStorage, MalwareScanner, NoMalwareScanner
from synapseos.modules.documents.application.ports import (
    ContentExtractor,
    DocumentRepository,
    DocumentSummariser,
)
from synapseos.modules.documents.application.use_cases import DocumentUseCases, ProcessDocumentStage
from synapseos.modules.documents.infrastructure.extractors import default_extractors
from synapseos.modules.documents.infrastructure.groq_summariser import GroqDocumentSummariser
from synapseos.modules.documents.infrastructure.ingestion_worker import CONCURRENCY, DocumentIngestionHandler
from synapseos.modules.documents.infrastructure.repository import SqlDocumentRepository


@dataclass(frozen=True, slots=True)
class DocumentServices:
    use_cases: DocumentUseCases
    process_stage: ProcessDocumentStage
    repository: DocumentRepository
    summariser: DocumentSummariser
    worker: Worker


def build_documents(
    *,
    settings: Settings,
    db: AsyncEngine,
    storage: FileStorage,
    queues: JobQueues,
    clock: Clock,
    summariser: DocumentSummariser | None = None,
    extractors: Sequence[ContentExtractor] | None = None,
    scanner: MalwareScanner | None = None,
) -> DocumentServices:
    repository = SqlDocumentRepository(db)
    summariser = summariser or GroqDocumentSummariser(settings.GROQ_API_KEY, settings.GROQ_MODEL)
    if scanner is None:
        scanner = ClamdScanner(settings.MALWARE_SCAN_URL) if settings.MALWARE_SCAN_URL else NoMalwareScanner()
    process = ProcessDocumentStage(
        repository, storage, extractors or default_extractors(), summariser, clock, scanner
    )
    return DocumentServices(
        use_cases=DocumentUseCases(repository, storage, clock),
        process_stage=process,
        repository=repository,
        summariser=summariser,
        worker=Worker(
            queues, DOCUMENT_INGESTION, DocumentIngestionHandler(process, queues), concurrency=CONCURRENCY
        ),
    )
