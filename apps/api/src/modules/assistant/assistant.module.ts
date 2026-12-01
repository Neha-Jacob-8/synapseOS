import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module';
import { MeetingsModule } from '../meetings/meetings.module';
import { SearchModule } from '../search/search.module';
import { TasksModule } from '../tasks/tasks.module';
import { AgentCatalog } from './application/agents/agent-catalog';
import { ChatModel } from './application/ports/chat-model.port';
import { AgentRunner } from './application/runtime/agent-runner';
import { RunAgentUseCase } from './application/use-cases/run-agent.use-case';
import { GroqChatModel } from './infrastructure/groq-chat-model';
import { AssistantHarnessController } from './interface/http/assistant-harness.controller';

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
  controllers: [AssistantHarnessController],
  providers: [
    { provide: ChatModel, useClass: GroqChatModel },
    AgentRunner,
    AgentCatalog,
    RunAgentUseCase,
  ],
})
export class AssistantModule {}
