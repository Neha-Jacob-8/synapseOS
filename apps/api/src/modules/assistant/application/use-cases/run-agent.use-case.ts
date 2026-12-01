import { Injectable } from '@nestjs/common';
import { Clock, NotFoundError, type WorkspaceScope } from '../../../../shared/kernel';
import { AgentCatalog, requestContext } from '../agents/agent-catalog';
import type { AgentName } from '../runtime/agent';
import { AgentRunner, type AgentRunResult } from '../runtime/agent-runner';

/**
 * The Phase 7 harness: one sub-agent, one question, no orchestrator.
 *
 * How each agent is evaluated on its own before the chatbot exists, and how a
 * bad orchestrator answer is later narrowed down — re-run the exact delegation
 * query against the agent alone.
 */
@Injectable()
export class RunAgentUseCase {
  constructor(
    private readonly catalog: AgentCatalog,
    private readonly runner: AgentRunner,
    private readonly clock: Clock,
  ) {}

  async execute(
    scope: WorkspaceScope,
    input: { agent: AgentName; query: string; enabled: boolean },
  ): Promise<AgentRunResult> {
    // Disabled reads as absent: a production deployment has no such route.
    if (!input.enabled) throw new NotFoundError('Route', 'http.not_found');

    // `scope` is the guard's object, passed straight through (§3.1).
    const agent = this.catalog.build(input.agent, scope);
    return this.runner.run(agent, input.query, { context: requestContext(this.clock.now()) });
  }
}
