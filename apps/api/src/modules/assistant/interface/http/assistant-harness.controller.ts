import { RateLimit } from '../../../../shared/rate-limit/rate-limit';
import { Body, Controller, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ValidationError, type WorkspaceScope } from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import { AppConfig } from '../../../../shared/config/config.module';
import { AGENT_NAMES, type AgentName } from '../../application/runtime/agent';
import type { AgentRunResult } from '../../application/runtime/agent-runner';
import { RunAgentUseCase } from '../../application/use-cases/run-agent.use-case';
import { AgentRunResponse, RunAgentDto } from './dto/assistant.dto';

/**
 * Phase 7's internal harness. Not part of the product surface: it 404s unless
 * ASSISTANT_HARNESS_ENABLED is on, and config validation refuses that in
 * production. Behind the real scope guard, so it exercises exactly the scope
 * an agent gets in the chatbot.
 */
@ApiTags('assistant')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'assistant/agents', version: '1' })
export class AssistantHarnessController {
  constructor(
    private readonly runAgent: RunAgentUseCase,
    private readonly config: AppConfig,
  ) {}

  @RateLimit('model')
  @Post(':agent/run')
  @HttpCode(HttpStatus.OK)
  @ApiParam({ name: 'agent', enum: AGENT_NAMES })
  @ApiOperation({
    summary: 'Development only — run one sub-agent against one question',
    description:
      'Returns the answer, every tool call, and any proposed changes (which are NOT applied). ' +
      '404 unless ASSISTANT_HARNESS_ENABLED is set; never available in production.',
  })
  @ApiResponse({ status: 200, type: AgentRunResponse })
  @ApiResponse({ status: 503, description: 'No model is configured.' })
  async run(
    @Scope() scope: WorkspaceScope,
    @Param('agent') agent: string,
    @Body() body: RunAgentDto,
  ): Promise<AgentRunResponse> {
    if (!(AGENT_NAMES as readonly string[]).includes(agent)) {
      throw new ValidationError(`agent must be one of ${AGENT_NAMES.join(', ')}`, 'request.invalid_agent');
    }
    const result = await this.runAgent.execute(scope, {
      agent: agent as AgentName,
      query: body.query,
      enabled: this.config.get('ASSISTANT_HARNESS_ENABLED'),
    });
    return toRunResponse(result);
  }
}

export const toRunResponse = (result: AgentRunResult): AgentRunResponse => ({
  agent: result.agent,
  ok: result.ok,
  answer: result.answer,
  toolCalls: result.toolCalls.map((call) => ({
    name: call.name,
    ok: call.ok,
    ...(call.error === undefined ? {} : { error: call.error }),
  })),
  pendingActions: result.pendingActions.map((action) => ({
    id: action.id,
    kind: action.kind,
    summary: action.summary,
  })),
  usage: { ...result.usage },
  iterations: result.iterations,
  durationMs: result.durationMs,
});
