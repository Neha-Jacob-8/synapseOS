"""The document aggregate.

The status is the ingestion STAGE, and the entity owns the transitions. Each
stage persists its output before the next begins (§3.2), so a retry resumes
from the last durable point: a failed summary does not re-parse the file.

`AWAITING_UPLOAD` exists because uploads bypass the API: the row is created, a
presigned URL handed out, and the bytes arrive later — or never.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import datetime
from typing import ClassVar, Final, Literal, get_args

from synapseos.kernel import AggregateRoot, ConflictError, DocumentId, DomainEvent, UserId, ValidationError
from synapseos.modules.documents.domain.file_type import validate_size

DocumentStatus = Literal[
    "AWAITING_UPLOAD", "EXTRACTING", "SUMMARISING", "READY", "FAILED_EXTRACTION", "FAILED_SUMMARY"
]
DOCUMENT_STATUSES: Final[tuple[DocumentStatus, ...]] = get_args(DocumentStatus)
Stage = Literal["EXTRACT", "SUMMARISE"]

MAX_FILENAME: Final = 400
MAX_FAILURE_REASON: Final = 2_000
# The failure reason doubles as the record of a malware rejection: no column
# needed, and the user sees why.
MALWARE_REJECTION: Final = "The file was rejected by the malware scanner"


@dataclass(frozen=True, kw_only=True)
class DocumentIngested(DomainEvent):
    event_name: ClassVar[str] = "documents.ingested"
    document_id: DocumentId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class DocumentIndexable(DomainEvent):
    """The document has text worth indexing — emitted after extraction AND
    after summarisation, because the summary is searched too."""

    event_name: ClassVar[str] = "documents.indexable"
    document_id: DocumentId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class DocumentRetryRequested(DomainEvent):
    """A retry must be an event: nothing polls for documents sitting in a
    stage, so without a fresh outbox row there is no fresh job."""

    event_name: ClassVar[str] = "documents.retry_requested"
    document_id: DocumentId
    owner_id: UserId
    stage: Stage


@dataclass(frozen=True, kw_only=True)
class DocumentFailed(DomainEvent):
    event_name: ClassVar[str] = "documents.failed"
    document_id: DocumentId
    owner_id: UserId


def count_words(text: str) -> int:
    return len(text.split())


class Document(AggregateRoot):
    def __init__(
        self,
        *,
        id: DocumentId,
        owner_id: UserId,
        filename: str,
        mime_type: str,
        size_bytes: int,
        storage_key: str,
        content_hash: str | None,
        status: DocumentStatus,
        failure_reason: str | None,
        extracted_text: str | None,
        word_count: int | None,
        summary: str | None,
        key_points: list[str] | None,
        uploaded_at: datetime,
        ready_at: datetime | None,
    ) -> None:
        super().__init__()
        self.id = id
        self.owner_id = owner_id
        self.filename = filename
        self.mime_type = mime_type
        self.size_bytes = size_bytes
        self.storage_key = storage_key
        self._content_hash = content_hash
        self._status: DocumentStatus = status
        self._failure_reason = failure_reason
        self._extracted_text = extracted_text
        self._word_count = word_count
        self._summary = summary
        self._key_points = key_points
        self.uploaded_at = uploaded_at
        self._ready_at = ready_at

    # ── Read access ───────────────────────────────────────────────────────
    @property
    def status(self) -> DocumentStatus:
        return self._status

    @property
    def failure_reason(self) -> str | None:
        return self._failure_reason

    @property
    def extracted_text(self) -> str | None:
        return self._extracted_text

    @property
    def word_count(self) -> int | None:
        return self._word_count

    @property
    def summary(self) -> str | None:
        return self._summary

    @property
    def key_points(self) -> list[str] | None:
        return None if self._key_points is None else list(self._key_points)

    @property
    def content_hash(self) -> str | None:
        return self._content_hash

    @property
    def ready_at(self) -> datetime | None:
        return self._ready_at

    @property
    def is_processing(self) -> bool:
        """The pipeline still owes this document work."""
        return self._status in ("EXTRACTING", "SUMMARISING")

    @property
    def has_failed(self) -> bool:
        return self._status in ("FAILED_EXTRACTION", "FAILED_SUMMARY")

    # ── Behaviour ─────────────────────────────────────────────────────────
    @classmethod
    def register(
        cls,
        *,
        id: DocumentId,
        owner_id: UserId,
        filename: str,
        mime_type: str,
        size_bytes: int,
        storage_key: str,
        now: datetime,
    ) -> Document:
        name = filename.strip()
        if not name:
            raise ValidationError("Filename is required", "documents.filename_required")
        if len(name) > MAX_FILENAME:
            raise ValidationError("Filename is too long", "documents.filename_too_long")
        validate_size(size_bytes)
        return cls(
            id=id,
            owner_id=owner_id,
            filename=name,
            mime_type=mime_type,
            size_bytes=size_bytes,
            storage_key=storage_key,
            content_hash=None,
            status="AWAITING_UPLOAD",
            failure_reason=None,
            extracted_text=None,
            word_count=None,
            summary=None,
            key_points=None,
            uploaded_at=now,
            ready_at=None,
        )

    def confirm_uploaded(self, now: datetime) -> None:
        """The caller has verified with storage that the object exists."""
        if self._status != "AWAITING_UPLOAD":
            raise ConflictError(
                f"Upload was already confirmed (status: {self._status})", "documents.already_uploaded"
            )
        self._status = "EXTRACTING"
        self._record(DocumentIngested(document_id=self.id, owner_id=self.owner_id, occurred_at=now))

    def complete_extraction(self, *, text: str, content_hash: str, now: datetime) -> None:
        self._extracted_text = text
        self._word_count = count_words(text)
        self._content_hash = content_hash
        self._failure_reason = None
        self._status = "SUMMARISING"
        # Findable as soon as there is text, before any summary exists.
        self._record(DocumentIndexable(document_id=self.id, owner_id=self.owner_id, occurred_at=now))

    def complete_summary(self, *, summary: str, key_points: list[str], now: datetime) -> None:
        self._summary = summary
        self._key_points = list(key_points)
        self._failure_reason = None
        self._status = "READY"
        self._ready_at = now
        self._record(DocumentIndexable(document_id=self.id, owner_id=self.owner_id, occurred_at=now))

    def fail_stage(self, stage: Stage, reason: str, now: datetime) -> None:
        """Only once retrying has stopped being worthwhile: a document marked
        FAILED makes the queue's next attempt skip it."""
        self._status = "FAILED_EXTRACTION" if stage == "EXTRACT" else "FAILED_SUMMARY"
        self._failure_reason = reason[:MAX_FAILURE_REASON]
        self._record(DocumentFailed(document_id=self.id, owner_id=self.owner_id, occurred_at=now))

    @property
    def rejected_as_malware(self) -> bool:
        return self._status == "FAILED_EXTRACTION" and (self._failure_reason or "").startswith(
            MALWARE_REJECTION
        )

    def reject_as_malware(self, signature: str | None, now: datetime) -> None:
        """Final: the stored bytes are deleted alongside, so there is nothing
        to retry and nothing to download."""
        self.fail_stage("EXTRACT", f"{MALWARE_REJECTION} ({signature or 'unnamed'})", now)

    def retry(self, now: datetime) -> Stage:
        """Re-run the failed stage, from the last durable point."""
        stage: Stage
        if self.rejected_as_malware:
            raise ConflictError(
                "A file rejected by the malware scanner cannot be retried", "documents.malware"
            )
        if self._status == "FAILED_EXTRACTION":
            self._status, stage = "EXTRACTING", "EXTRACT"
        elif self._status == "FAILED_SUMMARY":
            self._status, stage = "SUMMARISING", "SUMMARISE"
        else:
            raise ConflictError(
                f"Only a failed document can be retried (status: {self._status})", "documents.not_retryable"
            )
        self._failure_reason = None
        self._record(
            DocumentRetryRequested(document_id=self.id, owner_id=self.owner_id, stage=stage, occurred_at=now)
        )
        return stage


_WHITESPACE: Final = re.compile(r"[ \t]+")
_BLANK_LINES: Final = re.compile(r"\n{3,}")


def normalise_text(text: str) -> str:
    """Collapse the ragged whitespace extraction produces; keeps text readable
    and the summariser's token count down."""
    return _BLANK_LINES.sub("\n\n", _WHITESPACE.sub(" ", text.replace("\r\n", "\n"))).strip()
