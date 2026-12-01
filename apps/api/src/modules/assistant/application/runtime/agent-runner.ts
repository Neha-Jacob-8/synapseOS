import { Injectable, Logger } from '@nestjs/common';
import { DomainError, IdGenerator, ServiceUnavailableError } from '../../../../shared/kernel';
import {
  ChatModel,
  ChatModelError,
  ZERO_USAGE,
  addUsage,
  type ChatMessage,
  type TokenUsage,
  type ToolCall,
} from '../ports/chat-model.port';
import { toolSpecs, type Agent, type AgentName } from './agent';
import type { ProposedAction } from './pending-action';

/** Model round trips per run. A sub-agent that needs more is looping. */
const MAX_ITERATIONS = 6;

/**
 * Tool results are bounded before they go back to the model. Tools paginate
 * their own output; this is the backstop that keeps one oversized result from
 * blowing the context window.
 */
const MAX_TOOL_RESULT_CHARACTERS = 16_000;

export interface ToolCallRecord {
  readonly name: string;
  readonly arguments: unknown;
  readonly ok: boolean;
  readonly error?: string;
}

export interface AgentRunResult {
  readonly agent: AgentName;
  /** False when the run ended in a refusal, a model error, or the iteration cap. */
  readonly ok: boolean;
  readonly answer: string;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly pendingActions: readonly ProposedAction[];
  readonly usage: TokenUsage;
  readonly iterations: number;
  readonly durationMs: number;
}

/**
 * The agent loop: request → run the tool calls → feed back results → repeat
 * until the model answers in prose.
 *
 * Hand-rolled rather than a framework (§3.6) — it is short, and owning it is
 * what lets every rule below live in one place:
 *
 *  - Arguments are parsed and validated against the tool's strict schema
 *    before `run` sees them; failures go back to the model as error results
 *    it can correct, never as exceptions.
 *  - A domain error (not found, validation) is an error result too. Anything
 *    else is logged and reported to the model as a generic failure, so an
 *    internal message never leaks into an answer.
 *  - Tool calls in one model turn run concurrently and their results return
 *    together, in call order (§3.1).
 *  - Every tool call is logged with its arguments, so a bad answer can be
 *    traced to exactly what the agent asked for.
 */
@Injectable()
export class AgentRunner {
  private readonly logger = new Logger(AgentRunner.name);

  constructor(
    private readonly model: ChatModel,
    private readonly ids: IdGenerator,
  ) {}

  get isAvailable(): boolean {
    return this.model.isAvailable;
  }

  async run(
    agent: Agent,
    query: string,
    options: { readonly context?: string; readonly correlationId?: string } = {},
  ): Promise<AgentRunResult> {
    if (!this.model.isAvailable) {
      throw new ServiceUnavailableError(
        'The assistant is not configured on this deployment',
        'assistant.not_configured',
      );
    }

    const started = Date.now();
    const pendingActions: ProposedAction[] = [];
    const toolCalls: ToolCallRecord[] = [];
    let usage = ZERO_USAGE;

    // Per-request context (today's date) goes in the MESSAGE, never the system
    // prompt, which must stay byte-identical to be cacheable (§3.4).
    const messages: ChatMessage[] = [
      { role: 'system', content: agent.systemPrompt },
      { role: 'user', content: options.context === undefined ? query : `${options.context}\n\n${query}` },
    ];
    const specs = toolSpecs(agent.tools);

    const finish = (ok: boolean, answer: string, iterations: number): AgentRunResult => ({
      agent: agent.name,
      ok,
      answer,
      toolCalls,
      pendingActions,
      usage,
      iterations,
      durationMs: Date.now() - started,
    });

    for (let iteration = 1; iteration <= MAX_ITERATIONS; iteration += 1) {
      let completion;
      try {
        completion = await this.model.complete({ messages, tools: specs, effort: agent.effort });
      } catch (error) {
        if (error instanceof ChatModelError) {
          this.logger.warn({ agent: agent.name, kind: error.kind }, 'Model call failed');
          return finish(false, `The ${agent.name} specialist is unavailable: ${error.message}`, iteration);
        }
        throw error;
      }
      usage = addUsage(usage, completion.usage);

      if (completion.finishReason === 'refused') {
        return finish(false, `The ${agent.name} specialist declined to answer this request.`, iteration);
      }

      if (completion.toolCalls.length === 0) {
        const answer = completion.content?.trim() ?? '';
        if (answer === '') {
          return finish(false, `The ${agent.name} specialist returned no answer.`, iteration);
        }
        return finish(true, answer, iteration);
      }

      messages.push({ role: 'assistant', content: completion.content, toolCalls: completion.toolCalls });

      const results = await Promise.all(
        completion.toolCalls.map((call) => this.execute(agent, call, pendingActions, options.correlationId)),
      );
      for (const [index, call] of completion.toolCalls.entries()) {
        const result = results[index]!;
        toolCalls.push(result.record);
        messages.push({ role: 'tool', toolCallId: call.id, content: result.content });
      }
    }

    return finish(
      false,
      `The ${agent.name} specialist could not finish within ${MAX_ITERATIONS} steps. Try a narrower question.`,
      MAX_ITERATIONS,
    );
  }

  private async execute(
    agent: Agent,
    call: ToolCall,
    pendingActions: ProposedAction[],
    correlationId: string | undefined,
  ): Promise<{ record: ToolCallRecord; content: string }> {
    const fail = (args: unknown, error: string) => ({
      record: { name: call.name, arguments: args, ok: false, error },
      content: JSON.stringify({ error }),
    });

    const tool = agent.tools.find((candidate) => candidate.name === call.name);
    if (tool === undefined) {
      // A tool from another agent, or invented. The list it was given is the
      // whole of what it can do.
      return fail(call.arguments, `Unknown tool "${call.name}". Use only the tools you were given.`);
    }

    let raw: unknown;
    try {
      raw = call.arguments.trim() === '' ? {} : JSON.parse(call.arguments);
    } catch {
      return fail(call.arguments, 'Arguments were not valid JSON.');
    }

    const parsed = tool.input.safeParse(raw);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      this.logger.warn({ agent: agent.name, tool: call.name, args: raw, issues, correlationId }, 'Rejected tool arguments');
      return fail(raw, `Invalid arguments — ${issues}`);
    }

    this.logger.log({ agent: agent.name, tool: call.name, args: parsed.data, correlationId }, 'Agent tool call');

    try {
      const output = await tool.run(parsed.data, {
        propose: (draft) => {
          const action: ProposedAction = { ...draft, id: this.ids.uuid() };
          pendingActions.push(action);
          return action.id;
        },
      });
      const content = JSON.stringify(output ?? null);
      return {
        record: { name: call.name, arguments: parsed.data, ok: true },
        content:
          content.length <= MAX_TOOL_RESULT_CHARACTERS
            ? content
            : `${content.slice(0, MAX_TOOL_RESULT_CHARACTERS)}… [truncated; request a smaller page]`,
      };
    } catch (error) {
      if (error instanceof DomainError) return fail(parsed.data, error.message);
      this.logger.error({ err: error, agent: agent.name, tool: call.name, correlationId }, 'Tool failed');
      return fail(parsed.data, 'The tool failed unexpectedly.');
    }
  }
}
