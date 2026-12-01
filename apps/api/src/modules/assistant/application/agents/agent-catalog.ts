import { Injectable } from '@nestjs/common';
import { Clock, type WorkspaceScope } from '../../../../shared/kernel';
import { GetDocumentUseCase, ListDocumentsUseCase } from '../../../documents/documents.module';
import {
  GetMeetingUseCase,
  GetTranscriptUseCase,
  ListActionItemsUseCase,
  ListMeetingsUseCase,
} from '../../../meetings/meetings.module';
import { HybridSearchUseCase } from '../../../search/search.module';
import { GetTaskUseCase, ListTasksUseCase } from '../../../tasks/tasks.module';
import type { Agent, AgentName } from '../runtime/agent';
import { buildDocumentAgent } from './document-agent';
import { buildMeetingAgent } from './meeting-agent';
import { buildSearchAgent } from './search-agent';
import { buildTaskAgent } from './task-agent';

/**
 * Holds the domain use cases every agent needs, and nothing else.
 *
 * This is the only injectable thing in the agent layer, and it is not an
 * agent: it cannot answer a question or run a tool. Getting an agent out of
 * it requires handing it a `WorkspaceScope`, so there is still no path from
 * the DI container to a tool that skips authorization (§3.1 property 4).
 */
@Injectable()
export class AgentCatalog {
  constructor(
    private readonly listTasks: ListTasksUseCase,
    private readonly getTask: GetTaskUseCase,
    private readonly listMeetings: ListMeetingsUseCase,
    private readonly getMeeting: GetMeetingUseCase,
    private readonly getTranscript: GetTranscriptUseCase,
    private readonly listActionItems: ListActionItemsUseCase,
    private readonly listDocuments: ListDocumentsUseCase,
    private readonly getDocument: GetDocumentUseCase,
    private readonly search: HybridSearchUseCase,
    private readonly clock: Clock,
  ) {}

  build(name: AgentName, scope: WorkspaceScope): Agent {
    switch (name) {
      case 'task':
        return buildTaskAgent(scope, { listTasks: this.listTasks, getTask: this.getTask, clock: this.clock });
      case 'meeting':
        return buildMeetingAgent(scope, {
          listMeetings: this.listMeetings,
          getMeeting: this.getMeeting,
          getTranscript: this.getTranscript,
          listActionItems: this.listActionItems,
        });
      case 'document':
        return buildDocumentAgent(scope, { listDocuments: this.listDocuments, getDocument: this.getDocument });
      case 'search':
        return buildSearchAgent(scope, { search: this.search });
    }
  }
}

/**
 * Per-request context for an agent's first message. Dates belong here, never
 * in a system prompt, or every request is a cache miss (§3.4).
 */
export const requestContext = (now: Date): string => {
  const day = now.toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' });
  return `Today is ${day}, ${now.toISOString().slice(0, 10)} (UTC).`;
};
