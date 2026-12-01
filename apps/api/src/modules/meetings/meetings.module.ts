import { Module } from '@nestjs/common';
import { AppConfig } from '../../shared/config/config.module';
import { MeetingRepository, Transcriber } from './application/ports/meeting.ports';
import {
  ConfirmMeetingUploadUseCase,
  DeleteMeetingUseCase,
  GetMeetingAudioUrlUseCase,
  GetMeetingUseCase,
  GetTranscriptUseCase,
  ListMeetingsUseCase,
  ProcessMeetingStageUseCase,
  RequestMeetingUploadUseCase,
  RetryMeetingUseCase,
  UpdateMeetingUseCase,
} from './application/use-cases/meeting.use-cases';
import { AudioChunker } from './infrastructure/audio-chunker';
import { GroqTranscriber } from './infrastructure/groq-transcriber';
import { MeetingProcessingWorker } from './infrastructure/meeting-processing.worker';
import { PrismaMeetingRepository } from './infrastructure/prisma-meeting.repository';
import { MeetingsController } from './interface/http/meetings.controller';

/**
 * Meetings (Phase 6a): recording upload and transcription.
 *
 * Summaries and action items (6b) add stages to the same pipeline; nothing in
 * here needs to change shape for them.
 */
@Module({
  controllers: [MeetingsController],
  providers: [
    { provide: MeetingRepository, useClass: PrismaMeetingRepository },
    { provide: Transcriber, useClass: GroqTranscriber },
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

    MeetingProcessingWorker,
  ],
  // For the Phase 7 MeetingAgent, through the module root.
  exports: [ListMeetingsUseCase, GetMeetingUseCase, GetTranscriptUseCase],
})
export class MeetingsModule {}
