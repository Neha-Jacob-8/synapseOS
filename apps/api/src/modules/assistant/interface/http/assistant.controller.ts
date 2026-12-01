import { RateLimit } from '../../../../shared/rate-limit/rate-limit';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { DomainError, ValidationError, isUuid, type WorkspaceScope } from '../../../../shared/kernel';
import { RequireCapability, RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import type {
  Conversation,
  StoredMessage,
  StoredPendingAction,
} from '../../application/ports/assistant.repository';
import {
  ConverseUseCase,
  DeleteConversationUseCase,
  GetAssistantUsageUseCase,
  GetConversationUseCase,
  ListConversationsUseCase,
  ResolvePendingActionUseCase,
  type TurnResult,
} from '../../application/use-cases/conversation.use-cases';
import {
  AssistantUsageResponse,
  ChatMessageResponse,
  ChatTurnResponse,
  ConversationDetailResponse,
  ConversationListResponse,
  ConversationResponse,
  SendMessageDto,
  StoredPendingActionResponse,
  UsageQueryDto,
} from './dto/assistant.dto';

/**
 * The chat surface (Phase 8). One more destination alongside the standard
 * screens, never instead of them: everything here is also doable without it,
 * and with ASSISTANT_ENABLED off every route answers 404.
 *
 * Workspace-scoped like every content route, so HR elevated access works the
 * same way — `subjectUserId` and `justification` on the query, audited by the
 * guard — and a conversation is bound to that actor and subject.
 */
@ApiTags('assistant')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'assistant', version: '1' })
export class AssistantController {
  constructor(
    private readonly converse: ConverseUseCase,
    private readonly listConversations: ListConversationsUseCase,
    private readonly getConversation: GetConversationUseCase,
    private readonly deleteConversation: DeleteConversationUseCase,
    private readonly pendingActions: ResolvePendingActionUseCase,
  ) {}

  @RateLimit('model')
  @Post('chat')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Send a message and wait for the reply',
    description:
      'Starts a conversation when `conversationId` is omitted. The reply cites the records it ' +
      'drew on; proposed changes come back as pending actions that do nothing until confirmed. ' +
      'Prefer /assistant/chat/stream in a UI — a turn can take several seconds.',
  })
  @ApiResponse({ status: 200, type: ChatTurnResponse })
  @ApiResponse({ status: 404, description: 'Unknown conversation, or the assistant is disabled.' })
  @ApiResponse({ status: 429, description: 'Daily assistant limit reached.' })
  @ApiResponse({ status: 503, description: 'No model is configured.' })
  async chat(@Scope() scope: WorkspaceScope, @Body() body: SendMessageDto): Promise<ChatTurnResponse> {
    const turn = await this.converse.begin(scope, { conversationId: body.conversationId, message: body.message });
    return toTurnResponse(await turn.run());
  }

  @RateLimit('model')
  @Post('chat/stream')
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Send a message and stream progress (Server-Sent Events)',
    description:
      'Events: `conversation` { conversationId } first; `delegation_started` { agent, query } and ' +
      '`delegation_finished` { agent, ok, durationMs } as specialists are consulted; then `reply` ' +
      'with the same body as POST /assistant/chat, or `error` { code, detail }. Problems found ' +
      'before the stream opens (validation, 404, 429, 503) are ordinary HTTP errors.',
  })
  @ApiResponse({ status: 200, description: 'An event stream.' })
  @ApiResponse({ status: 404, description: 'Unknown conversation, or the assistant is disabled.' })
  @ApiResponse({ status: 429, description: 'Daily assistant limit reached.' })
  async stream(
    @Scope() scope: WorkspaceScope,
    @Body() body: SendMessageDto,
    @Res() response: Response,
  ): Promise<void> {
    // Everything that can fail as a normal HTTP error happens before the
    // first byte of the stream.
    const turn = await this.converse.begin(scope, { conversationId: body.conversationId, message: body.message });

    response.status(200);
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders();

    const send = (event: string, data: unknown): void => {
      response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('conversation', { conversationId: turn.conversation.id });
    try {
      const result = await turn.run((event) => send(event.type, event));
      send('reply', toTurnResponse(result));
    } catch (error) {
      send(
        'error',
        error instanceof DomainError
          ? { code: error.code, detail: error.message }
          : { code: 'internal', detail: 'The assistant failed to answer.' },
      );
    } finally {
      response.end();
    }
  }

  @Get('conversations')
  @ApiOperation({ summary: 'List conversations for this workspace, most recent first' })
  @ApiResponse({ status: 200, type: ConversationListResponse })
  async conversations(@Scope() scope: WorkspaceScope): Promise<ConversationListResponse> {
    return { items: (await this.listConversations.execute(scope)).map(toConversationResponse) };
  }

  @Get('conversations/:conversationId')
  @ApiParam({ name: 'conversationId', format: 'uuid' })
  @ApiOperation({ summary: 'Get a conversation with its messages and proposed changes' })
  @ApiResponse({ status: 200, type: ConversationDetailResponse })
  async conversation(
    @Scope() scope: WorkspaceScope,
    @Param('conversationId') conversationId: string,
  ): Promise<ConversationDetailResponse> {
    const detail = await this.getConversation.execute(scope, parseId(conversationId, 'conversationId'));
    return {
      conversation: toConversationResponse(detail.conversation),
      messages: detail.messages.map(toMessageResponse),
      pendingActions: detail.pendingActions.map(toPendingActionResponse),
    };
  }

  @Delete('conversations/:conversationId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiParam({ name: 'conversationId', format: 'uuid' })
  @ApiOperation({ summary: 'Delete a conversation' })
  @ApiResponse({ status: 204, description: 'Deleted.' })
  async remove(@Scope() scope: WorkspaceScope, @Param('conversationId') conversationId: string): Promise<void> {
    await this.deleteConversation.execute(scope, parseId(conversationId, 'conversationId'));
  }

  @Post('pending-actions/:actionId/confirm')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'actionId', format: 'uuid' })
  @ApiOperation({
    summary: 'Confirm a change the assistant proposed — the only way it takes effect',
    description:
      'Runs under this request\'s scope, which must match the conversation that proposed it. ' +
      'Status becomes CONFIRMED with { taskId }, or FAILED with { error }.',
  })
  @ApiResponse({ status: 200, type: StoredPendingActionResponse })
  @ApiResponse({ status: 409, description: 'Already confirmed or cancelled.' })
  async confirm(
    @Scope() scope: WorkspaceScope,
    @Param('actionId') actionId: string,
  ): Promise<StoredPendingActionResponse> {
    return toPendingActionResponse(await this.pendingActions.confirm(scope, parseId(actionId, 'actionId')));
  }

  @Post('pending-actions/:actionId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'actionId', format: 'uuid' })
  @ApiOperation({ summary: 'Cancel a proposed change' })
  @ApiResponse({ status: 200, type: StoredPendingActionResponse })
  @ApiResponse({ status: 409, description: 'Already confirmed or cancelled.' })
  async cancel(
    @Scope() scope: WorkspaceScope,
    @Param('actionId') actionId: string,
  ): Promise<StoredPendingActionResponse> {
    return toPendingActionResponse(await this.pendingActions.cancel(scope, parseId(actionId, 'actionId')));
  }
}

/**
 * Per-agent cost dashboard (§3.4). Counts only — no conversation content —
 * so it sits with organisation settings rather than workspace access.
 */
@ApiTags('assistant')
@ApiBearerAuth('access-token')
@Controller({ path: 'assistant/usage', version: '1' })
export class AssistantUsageController {
  constructor(private readonly usage: GetAssistantUsageUseCase) {}

  @Get()
  @RequireCapability('org_settings:manage')
  @ApiOperation({ summary: 'Assistant usage per agent, and delegations per turn' })
  @ApiResponse({ status: 200, type: AssistantUsageResponse })
  async get(@Query() query: UsageQueryDto): Promise<AssistantUsageResponse> {
    const days = query.days ?? 7;
    const summary = await this.usage.execute(days);
    return { days, ...summary, agents: [...summary.agents] };
  }
}

const parseId = (value: string, name: string): string => {
  if (!isUuid(value)) throw new ValidationError(`${name} must be a UUID`, `request.invalid_${name}`);
  return value;
};

const toConversationResponse = (conversation: Conversation): ConversationResponse => ({
  id: conversation.id,
  title: conversation.title,
  subjectUserId: conversation.subjectUserId,
  createdAt: conversation.createdAt.toISOString(),
  updatedAt: conversation.updatedAt.toISOString(),
});

const toMessageResponse = (message: StoredMessage): ChatMessageResponse => ({
  id: message.id,
  role: message.role,
  content: message.content,
  citations: message.citations.map((citation) => ({ ...citation })),
  delegations: message.delegations.map((delegation) => ({ ...delegation })),
  createdAt: message.createdAt.toISOString(),
});

const toPendingActionResponse = (action: StoredPendingAction): StoredPendingActionResponse => ({
  id: action.id,
  kind: action.kind,
  summary: action.summary,
  status: action.status,
  result: action.result === null ? null : { ...action.result },
  createdAt: action.createdAt.toISOString(),
  resolvedAt: action.resolvedAt?.toISOString() ?? null,
});

const toTurnResponse = (result: TurnResult): ChatTurnResponse => ({
  conversationId: result.conversation.id,
  reply: toMessageResponse(result.reply),
  pendingActions: result.pendingActions.map(toPendingActionResponse),
});
