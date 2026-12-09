"""Documents through the full stack: real Postgres, real S3 storage (RustFS),
real guards. The upload is a direct PUT to the presigned URL — exactly what a
browser does — so the storage round trip is exercised, not mocked."""

from __future__ import annotations

import httpx
import pytest

from synapseos.infra.outbox_relay import DOCUMENT_INGESTION
from synapseos.kernel import DocumentId, MalwareScanner, ScannerUnavailable, ScanVerdict, UserId
from synapseos.modules.documents.application.ports import ExtractionFailed
from synapseos.modules.documents.application.use_cases import ProcessDocumentStage
from synapseos.modules.documents.infrastructure.extractors import default_extractors
from tests.harness import API, Account, Harness, Org, org


@pytest.fixture
async def people(harness: Harness) -> Org:
    return await org(harness, "docs-")


async def upload(
    harness: Harness, who: Account, filename: str, content: bytes, mime_type: str = "text/plain"
) -> str:
    """Reserve → PUT the bytes. The browser half of the flow."""
    ticket = await harness.http.post(
        f"{API}/documents/upload-url",
        token=who.token,
        json={"filename": filename, "mimeType": mime_type, "sizeBytes": len(content)},
    )
    assert ticket.status_code == 201, ticket.text
    # Straight to storage, no Authorization header — the signature is the auth.
    async with httpx.AsyncClient() as storage:
        put = await storage.put(
            ticket.json()["uploadUrl"], content=content, headers={"Content-Type": mime_type}
        )
    assert put.is_success, f"upload failed: {put.status_code} {put.text}"
    return str(ticket.json()["documentId"])


async def confirm(harness: Harness, who: Account, document_id: str) -> httpx.Response:
    return await harness.http.post(f"{API}/documents/{document_id}/confirm", token=who.token)


# ── The two-step upload ───────────────────────────────────────────────────


async def test_reserves_uploads_directly_to_storage_and_confirms(harness: Harness, people: Org) -> None:
    document_id = await upload(
        harness,
        people.employee,
        "handover.md",
        b"# Handover\n\nThe migration runbook lives here.",
        "text/markdown",
    )
    confirmed = await confirm(harness, people.employee, document_id)
    assert confirmed.status_code == 200, confirmed.text
    body = confirmed.json()
    assert body["status"] == "EXTRACTING"
    assert body["isProcessing"] is True
    assert body["ownerId"] == people.employee.user_id
    assert "extractedText" not in body


async def test_confirm_emits_document_ingested_in_the_same_transaction(harness: Harness, people: Org) -> None:
    document_id = await upload(harness, people.employee, "notes.txt", b"hello there")
    await confirm(harness, people.employee, document_id)
    events = await harness.query(
        "SELECT event_name, aggregate_type, payload FROM outbox_events WHERE aggregate_id = :id",
        id=document_id,
    )
    assert [e["event_name"] for e in events] == ["documents.ingested"]
    assert events[0]["aggregate_type"] == "Document"
    assert events[0]["payload"]["ownerId"] == people.employee.user_id


async def test_refuses_to_confirm_when_no_file_was_uploaded(harness: Harness, people: Org) -> None:
    ticket = await harness.http.post(
        f"{API}/documents/upload-url",
        token=people.employee.token,
        json={"filename": "ghost.txt", "mimeType": "text/plain", "sizeBytes": 10},
    )
    confirmed = await confirm(harness, people.employee, ticket.json()["documentId"])
    assert confirmed.status_code == 409
    assert confirmed.json()["code"] == "documents.upload_missing"


async def test_refuses_to_confirm_twice(harness: Harness, people: Org) -> None:
    document_id = await upload(harness, people.employee, "once.txt", b"content here")
    assert (await confirm(harness, people.employee, document_id)).status_code == 200
    again = await confirm(harness, people.employee, document_id)
    assert again.status_code == 409
    assert again.json()["code"] == "documents.already_uploaded"


@pytest.mark.parametrize(
    "body",
    [
        {"filename": "huge.pdf", "mimeType": "application/pdf", "sizeBytes": 200 * 1024 * 1024},
        {"filename": "archive.zip", "mimeType": "application/zip", "sizeBytes": 1024},
        {"filename": "   ", "mimeType": "text/plain", "sizeBytes": 10},
        {"filename": "zero.txt", "mimeType": "text/plain", "sizeBytes": 0},
    ],
)
async def test_rejects_an_invalid_reservation_before_any_url_is_issued(
    harness: Harness, people: Org, body: dict[str, object]
) -> None:
    response = await harness.http.post(f"{API}/documents/upload-url", token=people.employee.token, json=body)
    assert response.status_code == 400, response.text
    assert await harness.query("SELECT id FROM documents") == []


async def test_a_size_mismatch_is_refused(harness: Harness, people: Org) -> None:
    document_id = await upload(harness, people.employee, "right.txt", b"twelve bytes")
    await harness.query("UPDATE documents SET size_bytes = 99 WHERE id = :id RETURNING id", id=document_id)
    response = await confirm(harness, people.employee, document_id)
    assert response.status_code == 400
    assert response.json()["code"] == "documents.size_mismatch"


# ── Cross-workspace isolation ─────────────────────────────────────────────


@pytest.fixture
async def private_document(harness: Harness, people: Org) -> str:
    document_id = await upload(harness, people.employee, "private.txt", b"confidential notes")
    await confirm(harness, people.employee, document_id)
    return document_id


async def test_hides_a_colleagues_document_from_every_path(
    harness: Harness, people: Org, private_document: str
) -> None:
    token = people.colleague.token
    assert (await harness.http.get(f"{API}/documents/{private_document}", token=token)).status_code == 404
    download = await harness.http.get(f"{API}/documents/{private_document}/download-url", token=token)
    assert download.status_code == 404
    assert (
        await harness.http.post(f"{API}/documents/{private_document}/retry", token=token)
    ).status_code == 404
    assert (await harness.http.delete(f"{API}/documents/{private_document}", token=token)).status_code == 404
    assert len(await harness.query("SELECT id FROM documents WHERE id = :id", id=private_document)) == 1


async def test_keeps_listings_scoped(harness: Harness, people: Org, private_document: str) -> None:
    theirs = (await harness.http.get(f"{API}/documents", token=people.colleague.token)).json()
    assert theirs["items"] == []
    assert theirs["total"] == 0
    mine = (await harness.http.get(f"{API}/documents", token=people.employee.token)).json()
    assert [d["id"] for d in mine["items"]] == [private_document]


async def test_refuses_an_admin_reading_an_employee_workspace(
    harness: Harness, people: Org, private_document: str
) -> None:
    response = await harness.http.get(
        f"{API}/documents", token=people.admin.token, params={"subjectUserId": people.employee.user_id}
    )
    assert response.status_code == 404


async def test_hr_reads_with_elevated_access_and_it_is_audited(
    harness: Harness, people: Org, private_document: str
) -> None:
    await harness.query("DELETE FROM audit_entries RETURNING id")
    response = await harness.http.get(
        f"{API}/documents",
        token=people.hr.token,
        params={"subjectUserId": people.employee.user_id, "justification": "Handover review"},
    )
    assert response.status_code == 200
    assert len(response.json()["items"]) == 1
    entries = await harness.query(
        "SELECT justification FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS'"
    )
    assert [e["justification"] for e in entries] == ["Handover review"]


async def test_list_filters_by_status_and_search(harness: Harness, people: Org) -> None:
    first = await upload(harness, people.employee, "roadmap.txt", b"the roadmap")
    await upload(harness, people.employee, "budget.txt", b"the budget")
    await confirm(harness, people.employee, first)

    by_status = await harness.http.get(
        f"{API}/documents", token=people.employee.token, params={"status": "AWAITING_UPLOAD"}
    )
    assert [d["filename"] for d in by_status.json()["items"]] == ["budget.txt"]
    by_search = await harness.http.get(
        f"{API}/documents", token=people.employee.token, params={"search": "ROAD"}
    )
    assert [d["filename"] for d in by_search.json()["items"]] == ["roadmap.txt"]


async def test_rejects_a_malformed_document_id(harness: Harness, people: Org) -> None:
    response = await harness.http.get(f"{API}/documents/not-a-uuid", token=people.employee.token)
    assert response.status_code == 400
    assert response.json()["code"] == "request.invalid_document_id"


# ── Download and delete ───────────────────────────────────────────────────


async def test_issues_a_working_short_lived_download_url(harness: Harness, people: Org) -> None:
    content = b"the actual file contents"
    document_id = await upload(harness, people.employee, "readme.txt", content)
    link = await harness.http.get(f"{API}/documents/{document_id}/download-url", token=people.employee.token)
    assert link.status_code == 200
    async with httpx.AsyncClient() as storage:
        fetched = await storage.get(link.json()["url"])
    assert fetched.is_success
    assert fetched.content == content
    # Forced download, so uploaded HTML cannot execute on the storage origin.
    assert "attachment" in fetched.headers.get("content-disposition", "")


async def test_removes_the_row_and_the_stored_object(harness: Harness, people: Org) -> None:
    document_id = await upload(harness, people.employee, "temp.txt", b"delete me soon")
    token = people.employee.token
    link = await harness.http.get(f"{API}/documents/{document_id}/download-url", token=token)
    assert (await harness.http.delete(f"{API}/documents/{document_id}", token=token)).status_code == 204

    assert await harness.query("SELECT id FROM documents WHERE id = :id", id=document_id) == []
    events = await harness.query(
        "SELECT event_name, payload FROM outbox_events WHERE aggregate_id = :id", id=document_id
    )
    assert events == [
        {
            "event_name": "documents.deleted",
            "payload": {"documentId": document_id, "ownerId": people.employee.user_id},
        }
    ]
    async with httpx.AsyncClient() as storage:
        assert not (await storage.get(link.json()["url"])).is_success


# ── Retry and the pipeline ────────────────────────────────────────────────


async def test_a_retry_queues_a_fresh_job_that_the_stage_actually_runs(harness: Harness, people: Org) -> None:
    # Whitespace only: extraction fails permanently, with no model involved.
    document_id = await upload(harness, people.employee, "blank.txt", b"   \n\n   ")
    token = people.employee.token
    assert (await confirm(harness, people.employee, document_id)).status_code == 200

    async def extract() -> str:
        return await harness.container.documents.process_stage(
            document_id=DocumentId(document_id),
            owner_id=UserId(people.employee.user_id),
            stage="EXTRACT",
            final_attempt=False,
        )

    assert await extract() == "failed"
    failed = (await harness.http.get(f"{API}/documents/{document_id}", token=token)).json()
    assert failed["status"] == "FAILED_EXTRACTION"
    assert failed["failureReason"] == "This file is empty"

    retried = await harness.http.post(f"{API}/documents/{document_id}/retry", token=token)
    assert retried.status_code == 200
    assert retried.json()["status"] == "EXTRACTING"

    events = await harness.query(
        "SELECT event_name, payload FROM outbox_events WHERE aggregate_id = :id ORDER BY occurred_at",
        id=document_id,
    )
    assert [e["event_name"] for e in events] == [
        "documents.ingested",
        "documents.failed",
        "documents.retry_requested",
    ]
    assert events[2]["payload"]["stage"] == "EXTRACT"
    assert events[2]["payload"]["ownerId"] == people.employee.user_id

    # And the stage runs again rather than skipping.
    assert await extract() == "failed"


class FakeScanner(MalwareScanner):
    def __init__(self, verdict: ScanVerdict | None) -> None:
        self.verdict = verdict
        self.scanned: list[bytes] = []

    @property
    def is_enabled(self) -> bool:
        return True

    async def scan(self, data: bytes) -> ScanVerdict:
        self.scanned.append(data)
        if self.verdict is None:
            raise ScannerUnavailable("down")
        return self.verdict


def scanning_stage(harness: Harness, scanner: MalwareScanner) -> ProcessDocumentStage:
    c = harness.container
    return ProcessDocumentStage(
        c.documents.repository, c.storage, default_extractors(), c.documents.summariser, c.clock, scanner
    )


async def test_a_file_the_scanner_flags_is_rejected_deleted_and_cannot_be_retried(
    harness: Harness, people: Org
) -> None:
    content = b"looks like a handover note"
    document_id = await upload(harness, people.employee, "notes.txt", content)
    assert (await confirm(harness, people.employee, document_id)).status_code == 200
    scanner = FakeScanner(ScanVerdict(clean=False, signature="Eicar-Test-Signature"))

    outcome = await scanning_stage(harness, scanner)(
        document_id=DocumentId(document_id),
        owner_id=UserId(people.employee.user_id),
        stage="EXTRACT",
        final_attempt=False,
    )
    assert outcome == "failed"
    assert scanner.scanned == [content]

    token = people.employee.token
    body = (await harness.http.get(f"{API}/documents/{document_id}", token=token)).json()
    assert body["status"] == "FAILED_EXTRACTION"
    assert body["failureReason"] == "The file was rejected by the malware scanner (Eicar-Test-Signature)"
    (row,) = await harness.query(
        "SELECT extracted_text, storage_key FROM documents WHERE id = :id", id=document_id
    )
    assert row["extracted_text"] is None  # no parser ever saw the bytes
    assert not (await harness.container.storage.head(row["storage_key"])).exists

    retry = await harness.http.post(f"{API}/documents/{document_id}/retry", token=token)
    assert (retry.status_code, retry.json()["code"]) == (409, "documents.malware")
    download = await harness.http.get(f"{API}/documents/{document_id}/download-url", token=token)
    assert (download.status_code, download.json()["code"]) == (409, "documents.malware")


async def test_no_verdict_means_no_extraction_until_the_scanner_answers(
    harness: Harness, people: Org
) -> None:
    content = b"Quarterly plan: ship billing."
    document_id = await upload(harness, people.employee, "plan.txt", content)
    await confirm(harness, people.employee, document_id)
    scanner = FakeScanner(None)
    stage = scanning_stage(harness, scanner)
    args = {
        "document_id": DocumentId(document_id),
        "owner_id": UserId(people.employee.user_id),
        "stage": "EXTRACT",
    }

    # Retryable while attempts remain: the job goes back to the queue.
    with pytest.raises(ExtractionFailed):
        await stage(**args, final_attempt=False)  # type: ignore[arg-type]
    assert await stage(**args, final_attempt=True) == "failed"  # type: ignore[arg-type]
    (row,) = await harness.query(
        "SELECT status, failure_reason, extracted_text FROM documents WHERE id = :id", id=document_id
    )
    assert row == {
        "status": "FAILED_EXTRACTION",
        "failure_reason": "The malware scanner is unavailable",
        "extracted_text": None,
    }

    # A clean verdict later lets it through.
    scanner.verdict = ScanVerdict(clean=True)
    assert (
        await harness.http.post(f"{API}/documents/{document_id}/retry", token=people.employee.token)
    ).status_code == 200
    assert await stage(**args, final_attempt=False) == "done"  # type: ignore[arg-type]


async def test_refuses_to_retry_a_document_that_has_not_failed(harness: Harness, people: Org) -> None:
    document_id = await upload(harness, people.employee, "fine.txt", b"nothing wrong here")
    response = await harness.http.post(f"{API}/documents/{document_id}/retry", token=people.employee.token)
    assert response.status_code == 409
    assert response.json()["code"] == "documents.not_retryable"


async def test_the_pipeline_runs_end_to_end_through_relay_and_worker(harness: Harness, people: Org) -> None:
    """Confirm → outbox → relay → queue → worker (EXTRACT) → queue → worker
    (SUMMARISE). No GROQ key in tests, so the summary stage fails visibly —
    after the extracted text was saved, which is the point of staging."""
    content = b"Quarterly plan: ship billing, hire two engineers, retire the legacy importer."
    document_id = await upload(harness, people.employee, "plan.txt", content)
    await confirm(harness, people.employee, document_id)

    container = harness.container
    assert await container.relay.drain() == 1
    assert (await container.queues.depth(DOCUMENT_INGESTION)).waiting == 1
    worker = container.documents.worker
    assert await worker.run_until_idle() == 2  # extract, then the summarise job it enqueued

    rows = await harness.query(
        "SELECT status, word_count, content_hash, failure_reason, extracted_text FROM documents WHERE id = :id",
        id=document_id,
    )
    assert rows[0]["status"] == "FAILED_SUMMARY"
    assert rows[0]["failure_reason"] == "Summarisation is not configured on this deployment"
    assert rows[0]["word_count"] == 11
    assert rows[0]["extracted_text"] == content.decode()
    assert len(rows[0]["content_hash"]) == 64

    events = await harness.query(
        "SELECT event_name FROM outbox_events WHERE aggregate_id = :id ORDER BY occurred_at", id=document_id
    )
    assert [e["event_name"] for e in events] == [
        "documents.ingested",
        "documents.indexable",
        "documents.failed",
    ]


async def test_requires_authentication(harness: Harness) -> None:
    assert (await harness.http.get(f"{API}/documents")).status_code == 401
