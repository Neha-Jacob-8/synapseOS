"""Document use cases. The HTTP ones take the request's authorized scope; the
worker's stage processor takes the owner from the job."""

from __future__ import annotations

import hashlib
from collections.abc import Sequence
from typing import Literal

import structlog

from synapseos.kernel import (
    Clock,
    ConflictError,
    DocumentId,
    FileStorage,
    MalwareScanner,
    NoMalwareScanner,
    NotFoundError,
    PresignedUrl,
    ScannerUnavailable,
    UserId,
    ValidationError,
    WorkspaceScope,
    new_id,
)
from synapseos.modules.documents.application.ports import (
    ContentExtractor,
    DocumentPage,
    DocumentQuery,
    DocumentRepository,
    DocumentSummariser,
    ExtractionFailed,
)
from synapseos.modules.documents.domain import Document, Stage, SupportedMimeType, validate_size

logger = structlog.get_logger("documents")

StageOutcome = Literal["done", "skipped", "failed"]


def _not_found() -> NotFoundError:
    return NotFoundError("Document", "documents.not_found")


class DocumentUseCases:
    def __init__(self, documents: DocumentRepository, storage: FileStorage, clock: Clock) -> None:
        self._documents = documents
        self._storage = storage
        self._clock = clock

    async def request_upload(
        self, scope: WorkspaceScope, *, filename: str, mime_type: SupportedMimeType, size_bytes: int
    ) -> tuple[Document, PresignedUrl]:
        """Step one of two: the row is created and a presigned URL handed back;
        the browser PUTs the bytes straight to storage."""
        validate_size(size_bytes)
        document_id = DocumentId(new_id())
        # The owner is in the key for whoever stares at a bucket during an
        # incident; the client's filename never is — it is attacker controlled.
        storage_key = f"documents/{scope.subject_user_id}/{document_id}"
        document = Document.register(
            id=document_id,
            owner_id=scope.subject_user_id,
            filename=filename,
            mime_type=mime_type,
            size_bytes=size_bytes,
            storage_key=storage_key,
            now=self._clock.now(),
        )
        presigned = await self._storage.presign_upload(
            key=storage_key, content_type=mime_type, content_length=size_bytes
        )
        await self._documents.save(scope, document)
        return document, presigned

    async def confirm_upload(self, scope: WorkspaceScope, id: DocumentId) -> Document:
        """Step two, verified against storage rather than trusted."""
        document = await self.get(scope, id)
        head = await self._storage.head(document.storage_key)
        if not head.exists:
            raise ConflictError("No file has been uploaded for this document yet", "documents.upload_missing")
        # The URL pins Content-Length, so a mismatch means the object is not
        # the one validation approved.
        if head.size_bytes != document.size_bytes:
            raise ValidationError(
                f"Uploaded file is {head.size_bytes} bytes; {document.size_bytes} were declared",
                "documents.size_mismatch",
            )
        document.confirm_uploaded(self._clock.now())
        # Row and DocumentIngested commit together; the relay takes it from here.
        await self._documents.save(scope, document)
        return document

    async def list(self, scope: WorkspaceScope, query: DocumentQuery) -> DocumentPage:
        return await self._documents.search(scope, query)

    async def get(self, scope: WorkspaceScope, id: DocumentId) -> Document:
        document = await self._documents.find_by_id(scope, id)
        if document is None:
            raise _not_found()
        return document

    async def download(self, scope: WorkspaceScope, id: DocumentId) -> PresignedUrl:
        # The scoped read comes BEFORE the URL exists: once issued, it is a
        # bearer credential for the object.
        document = await self.get(scope, id)
        if document.rejected_as_malware:
            raise ConflictError(
                "The file was rejected by the malware scanner and deleted", "documents.malware"
            )
        return await self._storage.presign_download(key=document.storage_key, filename=document.filename)

    async def delete(self, scope: WorkspaceScope, id: DocumentId) -> None:
        document = await self.get(scope, id)
        await self._documents.delete(scope, id)
        # After the row, and never fatal: an orphan object is wasted bytes; a
        # row pointing at a deleted file is a broken document.
        try:
            await self._storage.delete(document.storage_key)
        except Exception:
            logger.exception("document_object_delete_failed", storage_key=document.storage_key)

    async def retry(self, scope: WorkspaceScope, id: DocumentId) -> Document:
        document = await self.get(scope, id)
        # Records DocumentRetryRequested, which is what re-queues the stage.
        document.retry(self._clock.now())
        await self._documents.save(scope, document)
        return document


class ProcessDocumentStage:
    """The worker's half. Both stages are idempotent: delivery is at least
    once, so re-running EXTRACT on a document already SUMMARISING is a no-op."""

    def __init__(
        self,
        documents: DocumentRepository,
        storage: FileStorage,
        extractors: Sequence[ContentExtractor],
        summariser: DocumentSummariser,
        clock: Clock,
        scanner: MalwareScanner | None = None,
    ) -> None:
        self._documents = documents
        self._storage = storage
        self._extractors = list(extractors)
        self._summariser = summariser
        self._clock = clock
        self._scanner = scanner or NoMalwareScanner()

    async def __call__(
        self, *, document_id: DocumentId, owner_id: UserId, stage: Stage, final_attempt: bool
    ) -> StageOutcome:
        document = await self._documents.find_for_worker(document_id, owner_id)
        if document is None:
            # Deleted while the job waited. Throwing would retry, then dead-letter.
            logger.warning("document_job_for_missing_document", document_id=document_id)
            return "skipped"
        if stage == "EXTRACT":
            return (
                await self._extract(document, final_attempt) if document.status == "EXTRACTING" else "skipped"
            )
        return (
            await self._summarise(document, final_attempt) if document.status == "SUMMARISING" else "skipped"
        )

    async def _extract(self, document: Document, final_attempt: bool) -> StageOutcome:
        try:
            data = await self._storage.download(document.storage_key)
            if not await self._passes_scan(document, data):
                return "failed"
            extractor = next((e for e in self._extractors if e.supports(document.mime_type)), None)
            if extractor is None:
                raise ExtractionFailed(f"No extractor for {document.mime_type}", retryable=False)
            text = await extractor.extract(data, document.mime_type)
            document.complete_extraction(
                text=text, content_hash=hashlib.sha256(data).hexdigest(), now=self._clock.now()
            )
        except Exception as error:
            known = error if isinstance(error, ExtractionFailed) else None
            # An encrypted PDF is still encrypted next time; only a failure
            # that could clear goes back to the queue.
            if (known is None or known.retryable) and not final_attempt:
                raise
            reason = known.message if known is not None else "Could not read the file"
            document.fail_stage("EXTRACT", reason, self._clock.now())
            await self._documents.save_from_worker(document)
            if known is None:
                logger.error("document_extraction_failed", document_id=document.id, exc_info=error)
            return "failed"
        await self._documents.save_from_worker(document)
        return "done"

    async def _passes_scan(self, document: Document, data: bytes) -> bool:
        """Before any parser touches the bytes. An infected file fails for good
        and its object is deleted, so it can be neither processed nor
        downloaded. No verdict (scanner down) raises a retryable failure:
        unscanned bytes never go on to extraction."""
        if not self._scanner.is_enabled:
            return True
        try:
            verdict = await self._scanner.scan(data)
        except ScannerUnavailable as error:
            raise ExtractionFailed("The malware scanner is unavailable", retryable=True) from error
        if verdict.clean:
            return True
        logger.warning(
            "document_rejected_by_malware_scan", document_id=document.id, signature=verdict.signature
        )
        await self._storage.delete(document.storage_key)
        document.reject_as_malware(verdict.signature, self._clock.now())
        await self._documents.save_from_worker(document)
        return False

    async def _summarise(self, document: Document, final_attempt: bool) -> StageOutcome:
        if not self._summariser.is_available:
            # No amount of backoff conjures an API key.
            document.fail_stage(
                "SUMMARISE", "Summarisation is not configured on this deployment", self._clock.now()
            )
            await self._documents.save_from_worker(document)
            return "failed"
        try:
            result = await self._summariser.summarise(
                filename=document.filename, text=document.extracted_text or ""
            )
            document.complete_summary(
                summary=result.summary, key_points=result.key_points, now=self._clock.now()
            )
        except Exception as error:
            # Rate limits and timeouts dominate here, and those clear.
            if not final_attempt:
                raise
            document.fail_stage("SUMMARISE", str(error) or "Summarisation failed", self._clock.now())
            await self._documents.save_from_worker(document)
            return "failed"
        await self._documents.save_from_worker(document)
        return "done"
