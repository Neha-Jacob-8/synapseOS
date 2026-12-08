"""The meeting processing job handler — queue plumbing only; the rules live in
`ProcessMeetingStage`. Both job shapes come from the outbox relay:

  `meetings.transcription_requested` — TRANSCRIBE
  `meetings.summary_requested`       — SUMMARISE
"""

from __future__ import annotations

import json
from typing import Final

import structlog

from synapseos.infra.jobs import Job
from synapseos.kernel import MeetingId, UserId
from synapseos.modules.meetings.application.use_cases import ProcessMeetingStage
from synapseos.modules.meetings.domain import RetryStage

# Each job runs ffmpeg and then waits on the transcription API; more than two
# in one process mostly buys rate-limit errors.
CONCURRENCY: Final = 2

logger = structlog.get_logger("meetings")


class MeetingProcessingHandler:
    def __init__(self, process: ProcessMeetingStage) -> None:
        self._process = process

    async def __call__(self, job: Job) -> None:
        data = job.data
        payload = data.get("payload")
        aggregate_id = data.get("aggregateId")
        owner_id = payload.get("ownerId") if isinstance(payload, dict) else None
        if not isinstance(aggregate_id, str) or not isinstance(owner_id, str):
            raise ValueError(f"Malformed meeting job: {json.dumps(data)[:200]}")

        stage: RetryStage = "SUMMARISE" if job.name == "meetings.summary_requested" else "TRANSCRIBE"
        outcome = await self._process(
            meeting_id=MeetingId(aggregate_id),
            owner_id=UserId(owner_id),
            stage=stage,
            final_attempt=job.final_attempt,
        )
        logger.info("meeting_job_finished", meeting_id=aggregate_id, stage=stage, outcome=outcome)
