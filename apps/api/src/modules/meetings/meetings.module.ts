import { Module } from '@nestjs/common';
import { AppConfig } from '../../shared/config/config.module';
import { TasksModule } from '../tasks/tasks.module';
import {
  ActionItemRepository,
  MeetingRepository,
  MeetingSummariser,
  Transcriber,
} from './application/ports/meeting.ports';
import {
  AcceptActionItemUseCase,
  ConfirmMeetingUploadUseCase,
  CorrectTranscriptLineUseCase,
  DiscardActionItemUseCase,
  DeleteMeetingUseCase,
  GetMeetingAudioUrlUseCase,
  GetMeetingUseCase,
  GetTranscriptUseCase,
  ListActionItemsUseCase,
  ListMeetingsUseCase,
  ProcessMeetingStageUseCase,
  RegenerateSummaryUseCase,
  RequestMeetingUploadUseCase,
  RetryMeetingUseCase,
  UpdateMeetingUseCase,
} from './application/use-cases/meeting.use-cases';
import { AudioChunker } from './infrastructure/audio-chunker';
import { GroqMeetingSummariser } from './infrastructure/groq-meeting-summariser';
import { GroqTranscriber } from './infrastructure/groq-transcriber';
import { MeetingProcessingWorker } from './infrastructure/meeting-processing.worker';
import { PrismaActionItemRepository } from './infrastructure/prisma-action-item.repository';
import { PrismaMeetingRepository } from './infrastructure/prisma-meeting.repository';
import { MeetingsController } from './interface/http/meetings.controller';

/** Published contract (§2.3): read access for the assistant's MeetingAgent. */
export {
  GetMeetingUseCase,
  GetTranscriptUseCase,
  ListActionItemsUseCase,
  ListMeetingsUseCase,
} from './application/use-cases/meeting.use-cases';
export type { MeetingQuery } from './application/ports/meeting.ports';
export type { ActionItem } from './domain/action-item.entity';
export type { Meeting, MeetingStatus } from './domain/meeting.entity';
export type { TranscriptSegment } from './domain/transcript';

/**
 * Meetings (Phase 6): recording upload, transcription, summary, and action
 * items that the uploader can accept into tasks.
 *
 * Imports `TasksModule` for its published `CreateTaskUseCase` — the one way an
 * accepted action item becomes a task (§2.3).
 */
@Module({
  imports: [TasksModule],
  controllers: [MeetingsController],
  providers: [
    { provide: MeetingRepository, useClass: PrismaMeetingRepository },
    { provide: ActionItemRepository, useClass: PrismaActionItemRepository },
    { provide: Transcriber, useClass: GroqTranscriber },
    { provide: MeetingSummariser, useClass: GroqMeetingSummariser },
    {
      provide: AudioChunker,
      useFactory: (config: AppConfig) => new AudioChunker(config.get('FFMPEG_PATH')),
      inject: [AppConfig],
    },

    RequestMeetingUploadUseCase,
    ConfirmMeetingUploadUseCase,
    ListMeetingsUseCase,
    GetMeetingUseCase,
    GetTranscriptUseCase,
    GetMeetingAudioUrlUseCase,
    UpdateMeetingUseCase,
    DeleteMeetingUseCase,
    RetryMeetingUseCase,
    ProcessMeetingStageUseCase,
    ListActionItemsUseCase,
    AcceptActionItemUseCase,
    DiscardActionItemUseCase,
    CorrectTranscriptLineUseCase,
    RegenerateSummaryUseCase,

    MeetingProcessingWorker,
  ],
  // For the Phase 7 MeetingAgent, through the module root.
  exports: [ListMeetingsUseCase, GetMeetingUseCase, GetTranscriptUseCase, ListActionItemsUseCase],
})
export class MeetingsModule {}
