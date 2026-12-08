from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.infra.groq import GroqClient
from synapseos.infra.jobs import JobQueues, Worker
from synapseos.infra.outbox_relay import MEETING_PROCESSING
from synapseos.kernel import AudioStorage, Clock
from synapseos.modules.meetings.application.ports import (
    ActionItemRepository,
    MeetingRepository,
    MeetingSummariser,
    Transcriber,
)
from synapseos.modules.meetings.application.use_cases import (
    ActionItemUseCases,
    MeetingUseCases,
    ProcessMeetingStage,
)
from synapseos.modules.meetings.infrastructure.processing_worker import CONCURRENCY, MeetingProcessingHandler
from synapseos.modules.meetings.infrastructure.repository import SqlActionItemRepository, SqlMeetingRepository
from synapseos.modules.meetings.infrastructure.summariser import GroqMeetingSummariser
from synapseos.modules.meetings.infrastructure.transcription import AudioChunker, GroqTranscriber
from synapseos.modules.tasks import TaskUseCases


@dataclass(frozen=True, slots=True)
class MeetingServices:
    use_cases: MeetingUseCases
    action_items: ActionItemUseCases
    process_stage: ProcessMeetingStage
    repository: MeetingRepository
    action_item_repository: ActionItemRepository
    worker: Worker


def build_meetings(
    *,
    settings: Settings,
    db: AsyncEngine,
    storage: AudioStorage,
    queues: JobQueues,
    clock: Clock,
    tasks: TaskUseCases,
    groq: GroqClient | None,
    transcriber: Transcriber | None = None,
    summariser: MeetingSummariser | None = None,
) -> MeetingServices:
    repository = SqlMeetingRepository(db)
    items = SqlActionItemRepository(db)
    transcriber = transcriber or GroqTranscriber(
        groq, settings.GROQ_TRANSCRIPTION_MODEL, storage, AudioChunker(settings.FFMPEG_PATH)
    )
    summariser = summariser or GroqMeetingSummariser(groq, settings.GROQ_MODEL)
    process = ProcessMeetingStage(repository, transcriber, summariser, clock)
    return MeetingServices(
        use_cases=MeetingUseCases(repository, storage, clock),
        action_items=ActionItemUseCases(repository, items, tasks, clock),
        process_stage=process,
        repository=repository,
        action_item_repository=items,
        worker=Worker(queues, MEETING_PROCESSING, MeetingProcessingHandler(process), concurrency=CONCURRENCY),
    )
