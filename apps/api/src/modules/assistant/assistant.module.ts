import { Module } from '@nestjs/common';
import { AppConfig } from '../../shared/config/config.module';
import { DocumentsModule } from '../documents/documents.module';
import { MeetingsModule } from '../meetings/meetings.module';
import { SearchModule } from '../search/search.module';
import { TasksModule } from '../tasks/tasks.module';
import { AgentCatalog } from './application/agents/agent-catalog';
import { AssistantRepository, AssistantSettings } from './application/ports/assistant.repository';
import { ChatModel } from './application/ports/chat-model.port';
import { AgentRunner } from './application/runtime/agent-runner';
import {
  ConverseUseCase,
  DeleteConversationUseCase,
  GetAssistantUsageUseCase,
  GetConversationUseCase,
  ListConversationsUseCase,
  ResolvePendingActionUseCase,
} from './application/use-cases/conversation.use-cases';
import { RunAgentUseCase } from './application/use-cases/run-agent.use-case';
import { GroqChatModel } from './infrastructure/groq-chat-model';
import { PrismaAssistantRepository } from './infrastructure/prisma-assistant.repository';
import { AssistantHarnessController } from './interface/http/assistant-harness.controller';
import { AssistantController, AssistantUsageController } from './interface/http/assistant.controller';

/**
 * The assistant layer (Phases 7–8).
 *
 * It depends on the domain modules only through their published use cases —
 * the same contracts their HTTP controllers use — and nothing depends on it.
 * Removing this module from AppModule leaves every other feature intact,
 * which is the structural form of "the chatbot is additive".
 */
@Module({
  imports: [TasksModule, MeetingsModule, DocumentsModule, SearchModule],
  controllers: [AssistantController, AssistantUsageController, AssistantHarnessController],
  providers: [
    { provide: ChatModel, useClass: GroqChatModel },
    { provide: AssistantRepository, useClass: PrismaAssistantRepository },
    {
      provide: AssistantSettings,
      useFactory: (config: AppConfig): AssistantSettings => ({
        enabled: config.get('ASSISTANT_ENABLED'),
        dailyTokenLimit: config.get('ASSISTANT_DAILY_TOKEN_LIMIT'),
      }),
      inject: [AppConfig],
    },
    AgentRunner,
    AgentCatalog,
    RunAgentUseCase,
    ConverseUseCase,
    ListConversationsUseCase,
    GetConversationUseCase,
    DeleteConversationUseCase,
    ResolvePendingActionUseCase,
    GetAssistantUsageUseCase,
  ],
})
export class AssistantModule {}
