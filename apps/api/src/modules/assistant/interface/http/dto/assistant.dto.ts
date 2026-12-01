import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AGENT_NAMES } from '../../../application/runtime/agent';

export class RunAgentDto {
  @ApiProperty({ type: String, minLength: 1, maxLength: 2_000, example: 'What is overdue this week?' })
  @IsString()
  @MinLength(1)
  @MaxLength(2_000)
  query!: string;
}

export class TokenUsageResponse {
  @ApiProperty({ type: Number })
  promptTokens!: number;

  @ApiProperty({ type: Number })
  completionTokens!: number;

  @ApiProperty({ type: Number, description: 'Prompt tokens served from the provider cache.' })
  cachedTokens!: number;
}

export class ToolCallResponse {
  @ApiProperty({ type: String })
  name!: string;

  @ApiProperty({ type: Boolean })
  ok!: boolean;

  @ApiPropertyOptional({ type: String })
  error?: string;
}

export class PendingActionResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, enum: ['create_task', 'update_task_priority', 'complete_task'] })
  kind!: string;

  @ApiProperty({ type: String, description: 'What will happen if the user confirms.' })
  summary!: string;
}

export class AgentRunResponse {
  @ApiProperty({ type: String, enum: AGENT_NAMES })
  agent!: string;

  @ApiProperty({ type: Boolean, description: 'False on a refusal, model failure, or step limit.' })
  ok!: boolean;

  @ApiProperty({ type: String })
  answer!: string;

  @ApiProperty({ type: () => ToolCallResponse, isArray: true })
  toolCalls!: ToolCallResponse[];

  @ApiProperty({
    type: () => PendingActionResponse,
    isArray: true,
    description: 'Changes the agent proposed. Nothing has been changed.',
  })
  pendingActions!: PendingActionResponse[];

  @ApiProperty({ type: () => TokenUsageResponse })
  usage!: TokenUsageResponse;

  @ApiProperty({ type: Number })
  iterations!: number;

  @ApiProperty({ type: Number })
  durationMs!: number;
}

export class SendMessageDto {
  @ApiPropertyOptional({
    type: String,
    format: 'uuid',
    description: 'Continue this conversation. Omit to start a new one.',
  })
  @IsOptional()
  @IsUUID()
  conversationId?: string;

  @ApiProperty({ type: String, minLength: 1, maxLength: 4_000, example: 'Summarise my last meeting and show related open tasks.' })
  @IsString()
  @MinLength(1)
  @MaxLength(4_000)
  message!: string;
}

export class CitationResponse {
  @ApiProperty({ type: String, enum: ['TASK', 'MEETING', 'DOCUMENT'] })
  type!: string;

  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  title!: string;
}

export class DelegationResponse {
  @ApiProperty({ type: String, enum: AGENT_NAMES })
  agent!: string;

  @ApiProperty({ type: String, description: 'The exact question the specialist received.' })
  query!: string;

  @ApiProperty({ type: Boolean })
  ok!: boolean;

  @ApiProperty({ type: Number })
  durationMs!: number;
}

export class ChatMessageResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, enum: ['USER', 'ASSISTANT'] })
  role!: string;

  @ApiProperty({ type: String })
  content!: string;

  @ApiProperty({ type: () => CitationResponse, isArray: true, description: 'Records the answer drew on.' })
  citations!: CitationResponse[];

  @ApiProperty({ type: () => DelegationResponse, isArray: true })
  delegations!: DelegationResponse[];

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;
}

export class StoredPendingActionResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, enum: ['create_task', 'update_task_priority', 'complete_task'] })
  kind!: string;

  @ApiProperty({ type: String, description: 'What confirming will do, in words.' })
  summary!: string;

  @ApiProperty({ type: String, enum: ['PENDING', 'CONFIRMED', 'CANCELLED', 'FAILED'] })
  status!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'After confirming: { taskId } on success, { error } on failure.',
  })
  result!: Record<string, unknown> | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: string | null;
}

export class ChatTurnResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  conversationId!: string;

  @ApiProperty({ type: () => ChatMessageResponse })
  reply!: ChatMessageResponse;

  @ApiProperty({
    type: () => StoredPendingActionResponse,
    isArray: true,
    description: 'Changes proposed in this turn. Nothing changes until each is confirmed.',
  })
  pendingActions!: StoredPendingActionResponse[];
}

export class ConversationResponse {
  @ApiProperty({ type: String, format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String })
  title!: string;

  @ApiProperty({ type: String, format: 'uuid', description: 'Whose workspace it reads.' })
  subjectUserId!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  updatedAt!: string;
}

export class ConversationListResponse {
  @ApiProperty({ type: () => ConversationResponse, isArray: true })
  items!: ConversationResponse[];
}

export class ConversationDetailResponse {
  @ApiProperty({ type: () => ConversationResponse })
  conversation!: ConversationResponse;

  @ApiProperty({ type: () => ChatMessageResponse, isArray: true })
  messages!: ChatMessageResponse[];

  @ApiProperty({ type: () => StoredPendingActionResponse, isArray: true })
  pendingActions!: StoredPendingActionResponse[];
}

export class AgentUsageResponse {
  @ApiProperty({ type: String, description: 'orchestrator, task, meeting, document or search.' })
  agent!: string;

  @ApiProperty({ type: Number })
  runs!: number;

  @ApiProperty({ type: Number })
  failures!: number;

  @ApiProperty({ type: Number })
  promptTokens!: number;

  @ApiProperty({ type: Number })
  completionTokens!: number;

  @ApiProperty({ type: Number })
  cachedTokens!: number;

  @ApiProperty({ type: Number })
  averageDurationMs!: number;
}

export class AssistantUsageResponse {
  @ApiProperty({ type: Number })
  days!: number;

  @ApiProperty({ type: Number, description: 'User turns answered.' })
  turns!: number;

  @ApiProperty({
    type: Number,
    description: 'Average specialists consulted per turn. A rising value is the earliest sign of routing drift.',
  })
  averageDelegationsPerTurn!: number;

  @ApiProperty({ type: () => AgentUsageResponse, isArray: true })
  agents!: AgentUsageResponse[];
}

export class UsageQueryDto {
  @ApiPropertyOptional({ type: Number, minimum: 1, maximum: 90, default: 7 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(90)
  days?: number;
}
