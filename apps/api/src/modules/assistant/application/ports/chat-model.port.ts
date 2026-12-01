/**
 * The model behind every agent, as the assistant needs it and no more.
 *
 * A port rather than the Groq SDK directly so the runtime, the agents and
 * their tests never import a vendor — tests drive agents with a scripted model
 * that emits exactly the tool calls a case needs, which is the only way to
 * test what an agent does with a hostile tool call deterministically.
 */

export type Effort = 'low' | 'medium' | 'high';

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Raw JSON text as the model produced it — parsed and validated by the runner. */
  readonly arguments: string;
}

export type ChatMessage =
  | { readonly role: 'system'; readonly content: string }
  | { readonly role: 'user'; readonly content: string }
  | {
      readonly role: 'assistant';
      readonly content: string | null;
      readonly toolCalls?: readonly ToolCall[];
    }
  | { readonly role: 'tool'; readonly toolCallId: string; readonly content: string };

/** What the model is shown of a tool: a name, what it is for, and a JSON Schema. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

export interface TokenUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Prompt tokens served from the provider's prefix cache (§3.4). */
  readonly cachedTokens: number;
}

export interface ChatCompletion {
  readonly content: string | null;
  readonly toolCalls: readonly ToolCall[];
  /**
   * `refused` covers a provider's safety filter declining to answer. It is a
   * normal outcome, not an exception: an agent turns it into an error result
   * rather than taking down the conversation that called it (§3.1).
   */
  readonly finishReason: 'stop' | 'tool_calls' | 'length' | 'refused' | 'other';
  readonly usage: TokenUsage;
}

export abstract class ChatModel {
  abstract get isAvailable(): boolean;

  abstract complete(input: {
    readonly messages: readonly ChatMessage[];
    readonly tools: readonly ToolSpec[];
    readonly effort: Effort;
    readonly maxTokens?: number;
  }): Promise<ChatCompletion>;
}

export class ChatModelError extends Error {
  constructor(
    message: string,
    readonly kind: 'unavailable' | 'rate_limited' | 'rejected',
  ) {
    super(message);
    this.name = 'ChatModelError';
  }
}

export const ZERO_USAGE: TokenUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };

export const addUsage = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  promptTokens: a.promptTokens + b.promptTokens,
  completionTokens: a.completionTokens + b.completionTokens,
  cachedTokens: a.cachedTokens + b.cachedTokens,
});
