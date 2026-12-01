import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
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
