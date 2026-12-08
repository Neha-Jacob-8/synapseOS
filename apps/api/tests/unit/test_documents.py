from __future__ import annotations

import io
from datetime import UTC, datetime

import docx
import pytest
from pypdf import PdfWriter

from synapseos.kernel import (
    DocumentId,
    FileStorage,
    FixedClock,
    PresignedUrl,
    StoredObject,
    UserId,
    ValidationError,
    WorkspaceScope,
)
from synapseos.modules.documents.application.ports import (
    ContentExtractor,
    DocumentPage,
    DocumentQuery,
    DocumentRepository,
    DocumentSummariser,
    DocumentSummary,
    ExtractionFailed,
)
from synapseos.modules.documents.application.use_cases import ProcessDocumentStage
from synapseos.modules.documents.domain import MAX_FILE_BYTES, Document, sniff_mime_type, validate_size
from synapseos.modules.documents.infrastructure.extractors import (
    DocxExtractor,
    PdfExtractor,
    PlainTextExtractor,
)
from synapseos.modules.documents.infrastructure.groq_summariser import parse_summary

OWNER = UserId("44444444-4444-4444-8444-444444444444")
DOCUMENT = DocumentId("11111111-1111-4111-8111-111111111111")
NOW = datetime(2026, 12, 2, 10, 0, tzinfo=UTC)
DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


# ── sniff_mime_type: the adversarial cases ────────────────────────────────


def pdf(extra: str = "") -> bytes:
    return f"%PDF-1.7\n{extra}".encode("latin1")


def zip_with(entry: str) -> bytes:
    return b"PK\x03\x04" + b"\x00" * 26 + entry.encode()


def test_identifies_a_pdf_by_its_signature_ignoring_a_lying_content_type() -> None:
    assert sniff_mime_type(pdf(), "application/pdf") == "application/pdf"
    assert sniff_mime_type(pdf(), "text/plain") == "application/pdf"


def test_identifies_docx_by_the_word_entry_inside_the_zip() -> None:
    assert sniff_mime_type(zip_with("word/document.xml"), "application/pdf") == DOCX_TYPE


@pytest.mark.parametrize(
    "data",
    [
        zip_with("xl/workbook.xml"),  # XLSX shares the DOCX magic bytes
        bytes([0x7F, 0x45, 0x4C, 0x46, 0x02, 0x01, 0x01, 0x00, 0x00]),  # an ELF "report.pdf"
        bytes([0x41, 0x42, 0x00, 0x43, 0x44]),  # NUL bytes
        b"",
        bytes([0xC3, 0x28, 0x41]),  # invalid UTF-8
    ],
)
def test_rejects_what_is_not_a_supported_document(data: bytes) -> None:
    with pytest.raises(ValidationError) as caught:
        sniff_mime_type(data, "text/plain")
    assert caught.value.code == "documents.unsupported_type"


def test_accepts_utf8_text_and_honours_the_declared_markdown_flavour() -> None:
    text = "# Heading\n\nSome notes — with an em dash.".encode()
    assert sniff_mime_type(text, "text/markdown") == "text/markdown"
    assert sniff_mime_type(text, "text/plain") == "text/plain"


def test_a_multibyte_character_cut_by_the_sample_is_still_text() -> None:
    assert sniff_mime_type(b"a" * 8191 + "—".encode(), "text/plain") == "text/plain"


@pytest.mark.parametrize(
    ("size", "code"), [(0, "documents.empty_file"), (MAX_FILE_BYTES + 1, "documents.too_large")]
)
def test_validate_size_rejects(size: int, code: str) -> None:
    with pytest.raises(ValidationError) as caught:
        validate_size(size)
    assert caught.value.code == code


def test_validate_size_accepts_exactly_the_limit() -> None:
    assert validate_size(MAX_FILE_BYTES) == MAX_FILE_BYTES


# ── The aggregate ─────────────────────────────────────────────────────────


def registered() -> Document:
    document = Document.register(
        id=DOCUMENT,
        owner_id=OWNER,
        filename="  plan.txt ",
        mime_type="text/plain",
        size_bytes=100,
        storage_key="documents/plan.txt",
        now=NOW,
    )
    document.confirm_uploaded(NOW)
    document.pull_events()
    return document


def test_register_trims_and_validates_the_filename() -> None:
    assert registered().filename == "plan.txt"
    for name, code in [("  ", "documents.filename_required"), ("x" * 401, "documents.filename_too_long")]:
        with pytest.raises(ValidationError) as caught:
            Document.register(
                id=DOCUMENT,
                owner_id=OWNER,
                filename=name,
                mime_type="text/plain",
                size_bytes=1,
                storage_key="k",
                now=NOW,
            )
        assert caught.value.code == code


def test_confirm_records_documents_ingested_in_the_typescript_shape() -> None:
    document = Document.register(
        id=DOCUMENT,
        owner_id=OWNER,
        filename="a.txt",
        mime_type="text/plain",
        size_bytes=1,
        storage_key="k",
        now=NOW,
    )
    document.confirm_uploaded(NOW)
    [event] = document.pull_events()
    assert event.payload() == {
        "eventName": "documents.ingested",
        "correlationId": None,
        "occurredAt": "2026-12-02T10:00:00.000Z",
        "documentId": DOCUMENT,
        "ownerId": OWNER,
    }


@pytest.mark.parametrize("stage", ["EXTRACT", "SUMMARISE"])
def test_retry_records_an_event_for_the_failed_stage(stage: str) -> None:
    document = registered()
    if stage == "SUMMARISE":
        document.complete_extraction(text="text", content_hash="hash", now=NOW)
    document.fail_stage(stage, "boom", NOW)  # type: ignore[arg-type]
    document.pull_events()

    assert document.retry(NOW) == stage
    assert document.status == ("EXTRACTING" if stage == "EXTRACT" else "SUMMARISING")
    assert document.failure_reason is None
    [event] = document.pull_events()
    assert event.payload()["eventName"] == "documents.retry_requested"
    assert event.payload()["stage"] == stage


def test_fail_stage_truncates_the_reason() -> None:
    document = registered()
    document.fail_stage("EXTRACT", "x" * 5_000, NOW)
    assert len(document.failure_reason or "") == 2_000


# ── ProcessDocumentStage ──────────────────────────────────────────────────


class InMemoryDocuments(DocumentRepository):
    def __init__(self) -> None:
        self.rows: dict[str, Document] = {}

    async def find_for_worker(self, id: DocumentId, owner_id: UserId) -> Document | None:
        document = self.rows.get(id)
        return document if document is not None and document.owner_id == owner_id else None

    async def save_from_worker(self, document: Document) -> None:
        document.pull_events()
        self.rows[document.id] = document

    async def find_by_id(self, scope: WorkspaceScope, id: DocumentId) -> Document | None:
        raise NotImplementedError

    async def search(self, scope: WorkspaceScope, query: DocumentQuery) -> DocumentPage:
        raise NotImplementedError

    async def save(self, scope: WorkspaceScope, document: Document) -> None:
        raise NotImplementedError

    async def delete(self, scope: WorkspaceScope, id: DocumentId) -> bool:
        raise NotImplementedError


class FakeStorage(FileStorage):
    async def download(self, key: str) -> bytes:
        return b"Quarterly plan: ship billing, hire two engineers."

    async def presign_upload(self, **_: object) -> PresignedUrl:  # type: ignore[override]
        raise NotImplementedError

    async def presign_download(self, **_: object) -> PresignedUrl:  # type: ignore[override]
        raise NotImplementedError

    async def download_to_file(self, key: str, destination_path: str) -> None:
        raise NotImplementedError

    async def head(self, key: str) -> StoredObject:
        raise NotImplementedError

    async def delete(self, key: str) -> None:
        raise NotImplementedError


class FakeExtractor(ContentExtractor):
    def __init__(self) -> None:
        self.outcome: str | Exception = "Quarterly plan: ship billing, hire two engineers."

    def supports(self, mime_type: str) -> bool:
        return True

    async def extract(self, data: bytes, mime_type: str) -> str:
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class FakeSummariser(DocumentSummariser):
    def __init__(self) -> None:
        self.available = True
        self.outcome: DocumentSummary | Exception = DocumentSummary("A quarterly plan.", ["Ship billing"])

    @property
    def is_available(self) -> bool:
        return self.available

    async def summarise(self, *, filename: str, text: str) -> DocumentSummary:
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class Pipeline:
    def __init__(self) -> None:
        self.documents = InMemoryDocuments()
        self.extractor = FakeExtractor()
        self.summariser = FakeSummariser()
        self.process = ProcessDocumentStage(
            self.documents, FakeStorage(), [self.extractor], self.summariser, FixedClock(NOW)
        )
        document = registered()
        self.documents.rows[document.id] = document

    @property
    def document(self) -> Document:
        return self.documents.rows[DOCUMENT]

    async def run(self, stage: str, final_attempt: bool = False) -> str:
        return await self.process(
            document_id=DOCUMENT,
            owner_id=OWNER,
            stage=stage,  # type: ignore[arg-type]
            final_attempt=final_attempt,
        )


@pytest.fixture
def pipeline() -> Pipeline:
    return Pipeline()


async def test_runs_both_stages_to_ready(pipeline: Pipeline) -> None:
    assert await pipeline.run("EXTRACT") == "done"
    assert await pipeline.run("SUMMARISE") == "done"
    assert pipeline.document.status == "READY"
    assert pipeline.document.key_points == ["Ship billing"]
    assert pipeline.document.ready_at == NOW


async def test_a_retryable_failure_stays_in_its_stage_so_the_next_attempt_runs(pipeline: Pipeline) -> None:
    pipeline.extractor.outcome = ExtractionFailed("Storage timed out", retryable=True)
    with pytest.raises(ExtractionFailed, match="Storage timed out"):
        await pipeline.run("EXTRACT")
    assert pipeline.document.status == "EXTRACTING"

    pipeline.extractor.outcome = "Recovered text"
    assert await pipeline.run("EXTRACT") == "done"
    assert pipeline.document.status == "SUMMARISING"


async def test_the_final_attempt_fails_the_document_instead_of_raising(pipeline: Pipeline) -> None:
    pipeline.extractor.outcome = ExtractionFailed("Storage timed out", retryable=True)
    assert await pipeline.run("EXTRACT", final_attempt=True) == "failed"
    assert pipeline.document.status == "FAILED_EXTRACTION"
    assert pipeline.document.failure_reason == "Storage timed out"


async def test_an_unknown_error_is_reported_generically_on_the_final_attempt(pipeline: Pipeline) -> None:
    pipeline.extractor.outcome = RuntimeError("secret internal detail")
    assert await pipeline.run("EXTRACT", final_attempt=True) == "failed"
    assert pipeline.document.failure_reason == "Could not read the file"


async def test_a_summary_error_retries_then_fails(pipeline: Pipeline) -> None:
    await pipeline.run("EXTRACT")
    pipeline.summariser.outcome = RuntimeError("Rate limited")
    with pytest.raises(RuntimeError, match="Rate limited"):
        await pipeline.run("SUMMARISE")
    assert pipeline.document.status == "SUMMARISING"
    assert await pipeline.run("SUMMARISE", final_attempt=True) == "failed"
    assert pipeline.document.status == "FAILED_SUMMARY"


async def test_a_permanent_extraction_error_fails_at_once(pipeline: Pipeline) -> None:
    pipeline.extractor.outcome = ExtractionFailed("This PDF is password protected", retryable=False)
    assert await pipeline.run("EXTRACT") == "failed"
    assert pipeline.document.status == "FAILED_EXTRACTION"


async def test_no_summariser_fails_summarisation_at_once(pipeline: Pipeline) -> None:
    await pipeline.run("EXTRACT")
    pipeline.summariser.available = False
    assert await pipeline.run("SUMMARISE") == "failed"
    assert "not configured" in (pipeline.document.failure_reason or "")


async def test_redelivery_of_a_finished_stage_is_skipped(pipeline: Pipeline) -> None:
    await pipeline.run("EXTRACT")
    assert await pipeline.run("EXTRACT") == "skipped"


async def test_a_deleted_document_is_skipped(pipeline: Pipeline) -> None:
    pipeline.documents.rows.clear()
    assert await pipeline.run("EXTRACT") == "skipped"


# ── Extractors and the summary parser ─────────────────────────────────────


def docx_bytes(*paragraphs: str) -> bytes:
    document = docx.Document()
    for paragraph in paragraphs:
        document.add_paragraph(paragraph)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def blank_pdf(*, password: str | None = None) -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    if password is not None:
        writer.encrypt(password)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


async def test_docx_extraction() -> None:
    data = docx_bytes("Handover notes", "The   migration runbook lives here.")
    assert sniff_mime_type(data, "application/pdf") == DOCX_TYPE
    assert (
        await DocxExtractor().extract(data, DOCX_TYPE)
        == "Handover notes\n\nThe migration runbook lives here."
    )


async def test_corrupt_and_empty_word_documents_fail_permanently() -> None:
    for data, message in [
        (b"PK\x03\x04garbage", "could not be read"),
        (docx_bytes(""), "appears to be empty"),
    ]:
        with pytest.raises(ExtractionFailed, match=message) as caught:
            await DocxExtractor().extract(data, DOCX_TYPE)
        assert caught.value.retryable is False


async def test_a_pdf_without_text_is_reported_as_a_scan() -> None:
    with pytest.raises(ExtractionFailed, match="scanned document"):
        await PdfExtractor().extract(blank_pdf(), "application/pdf")


async def test_an_encrypted_pdf_is_reported_as_password_protected() -> None:
    with pytest.raises(ExtractionFailed, match="password protected") as caught:
        await PdfExtractor().extract(blank_pdf(password="s3cret"), "application/pdf")
    assert caught.value.retryable is False


async def test_a_corrupt_pdf_cannot_be_read() -> None:
    with pytest.raises(ExtractionFailed, match="could not be read"):
        await PdfExtractor().extract(b"%PDF-1.7 not really", "application/pdf")


async def test_plain_text_is_normalised_and_empty_text_fails() -> None:
    assert await PlainTextExtractor().extract(b"a  \t b\r\n\n\n\nc", "text/plain") == "a b\n\nc"
    with pytest.raises(ExtractionFailed, match="This file is empty"):
        await PlainTextExtractor().extract(b"  \n\n  ", "text/plain")


def test_parse_summary_validates_rather_than_trusts() -> None:
    parsed = parse_summary('Sure! ```{"summary": " Plan. ", "keyPoints": ["a", 3, "b"]}```')
    assert parsed == DocumentSummary("Plan.", ["a", "b"])
    assert parse_summary('{"summary": "x"}').key_points == []
    for raw in ["no json here", '{"summary": ""}', '{"keyPoints": []}']:
        with pytest.raises(ValueError, match="Summariser"):
            parse_summary(raw)
