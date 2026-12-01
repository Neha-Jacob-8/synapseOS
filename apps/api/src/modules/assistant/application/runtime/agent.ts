import type { z } from 'zod';
import type { Effort, ToolSpec } from '../ports/chat-model.port';
import type { PendingActionDraft } from './pending-action';

/**
 * What a tool's `run` can do besides return data.
 *
 * Write tools never mutate (§3.1). They call `propose`, which records a
 * pending action for the user to confirm and returns its id — the only way
 * an agent's decision to change something can reach the domain is through a
 * person pressing "confirm".
 */
export interface ToolContext {
  propose(action: PendingActionDraft): string;
  /** Record a workspace item the answer may draw on, for citations (§3.1). */
  cite(reference: Citation): void;
}

/** A link from an answer back to the record it came from. */
export interface Citation {
  readonly type: 'TASK' | 'MEETING' | 'DOCUMENT';
  readonly id: string;
  readonly title: string;
}

/**
 * One tool, closed over an authorized scope by the factory that built it.
 *
 * `input` is the zod schema the arguments are validated against; `parameters`
 * is the JSON Schema the model is shown. Every input schema is `.strict()`, so
 * an argument the schema does not declare — an injected `ownerId`, say — is a
 * validation error rather than something silently ignored.
 */
export interface Tool<Input = unknown> {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly input: z.ZodType<Input>;
  run(input: Input, context: ToolContext): Promise<unknown>;
}

export const defineTool = <Schema extends z.ZodTypeAny>(tool: {
  name: string;
  description: string;
  parameters: Readonly<Record<string, unknown>>;
  input: Schema;
  run(input: z.infer<Schema>, context: ToolContext): Promise<unknown>;
}): Tool => tool as unknown as Tool;

export const AGENT_NAMES = ['task', 'meeting', 'document', 'search'] as const;
export type AgentName = (typeof AGENT_NAMES)[number];

/**
 * A fully built agent: a static prompt, an effort level, and tools that
 * already carry their scope. Produced only by the factories in `agents/`,
 * each of which requires a `WorkspaceScope` — there is no other way to get
 * one (§3.1 property 4).
 */
export interface Agent {
  readonly name: AgentName | 'orchestrator';
  /** Byte-stable: no dates, ids or names, so the prefix stays cacheable (§3.4). */
  readonly systemPrompt: string;
  readonly effort: Effort;
  readonly tools: readonly Tool[];
}

export const toolSpecs = (tools: readonly Tool[]): ToolSpec[] =>
  tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
