"""The document ingestion job handler.

Owns no business logic — only the queue plumbing around `ProcessDocumentStage`.
Three job shapes arrive on the queue:

  `documents.ingested`        — from the relay, meaning EXTRACT
  `documents.retry_requested` — from the relay, carrying the stage
  `documents.summarise`       — enqueued here after a good extraction
"""

from __future__ import annotations

import json
from typing import Final

from synapseos.infra.jobs import Job, JobQueues
from synapseos.infra.outbox_relay import DOCUMENT_INGESTION
from synapseos.kernel import DocumentId, UserId
from synapseos.modules.documents.application.use_cases import ProcessDocumentStage
from synapseos.modules.documents.domain import Stage

# Extraction is CPU-bound and loads whole files; more buys memory pressure,
# not throughput.
CONCURRENCY: Final = 2


def summarise_job_id(document_id: str, parent_job_id: str) -> str:
    """Derived from the EXTRACT job's id: a redelivered extraction collapses
    into the summary already queued, while a retried one (a new job) gets a
    fresh summary."""
    return f"document-{document_id}-summarise-{parent_job_id}"


class DocumentIngestionHandler:
    def __init__(self, process: ProcessDocumentStage, queues: JobQueues) -> None:
        self._process = process
        self._queues = queues

    async def __call__(self, job: Job) -> None:
        data = job.data
        payload = data.get("payload")
        aggregate_id = data.get("aggregateId")
        owner_id = payload.get("ownerId") if isinstance(payload, dict) else None
        if not isinstance(aggregate_id, str) or not isinstance(owner_id, str):
            raise ValueError(f"Malformed ingestion job: {json.dumps(data)[:200]}")

        retry_stage = payload.get("stage") if isinstance(payload, dict) else None
        stage: Stage = (
            "SUMMARISE"
            if job.name == "documents.summarise"
            or (job.name == "documents.retry_requested" and retry_stage == "SUMMARISE")
            else "EXTRACT"
        )
        outcome = await self._process(
            document_id=DocumentId(aggregate_id),
            owner_id=UserId(owner_id),
            stage=stage,
            final_attempt=job.final_attempt,
        )
        # A separate job, not chained inline: a failed summary then retries one
        # API call instead of re-parsing the file.
        if stage == "EXTRACT" and outcome == "done":
            await self._queues.enqueue(
                DOCUMENT_INGESTION,
                "documents.summarise",
                {"aggregateId": aggregate_id, "payload": {"ownerId": owner_id, "stage": "SUMMARISE"}},
                job_id=summarise_job_id(aggregate_id, job.id),
            )
