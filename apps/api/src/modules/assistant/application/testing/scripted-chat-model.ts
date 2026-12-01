import {
  ChatModel,
  type ChatCompletion,
  type ChatMessage,
  type Effort,
  type ToolSpec,
} from '../ports/chat-model.port';

export interface ScriptedTurn {
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ToolSpec[];
  readonly effort: Effort;
}

/**
 * A model that does exactly what a test tells it to.
 *
 * Each step receives what the real model would have seen — the messages so
 * far and the tool list — and returns the completion. That is how tests make
 * an agent issue a hostile tool call on demand, and then inspect precisely
 * what came back from the tool.
 */
export class ScriptedChatModel extends ChatModel {
  available = true;
  readonly turns: ScriptedTurn[] = [];
  private steps: Array<(turn: ScriptedTurn) => ChatCompletion | Promise<ChatCompletion>> = [];

  get isAvailable(): boolean {
    return this.available;
  }

  script(...steps: Array<(turn: ScriptedTurn) => ChatCompletion | Promise<ChatCompletion>>): void {
    this.steps = [...steps];
    this.turns.length = 0;
  }

  async complete(input: {
    messages: readonly ChatMessage[];
    tools: readonly ToolSpec[];
    effort: Effort;
  }): Promise<ChatCompletion> {
    const turn = { messages: [...input.messages], tools: input.tools, effort: input.effort };
    this.turns.push(turn);
    const step = this.steps.shift();
    if (step === undefined) throw new Error('ScriptedChatModel: no step left for this turn');
    return step(turn);
  }
}

const USAGE = { promptTokens: 100, completionTokens: 20, cachedTokens: 0 };

/** The model calls these tools, in one turn. */
export const callTools = (
  ...calls: Array<{ name: string; args: Record<string, unknown> | string }>
): ChatCompletion => ({
  content: null,
  toolCalls: calls.map((call, index) => ({
    id: `call_${index}_${call.name}`,
    name: call.name,
    arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
  })),
  finishReason: 'tool_calls',
  usage: USAGE,
});

/** The model answers in prose. */
export const answer = (content: string): ChatCompletion => ({
  content,
  toolCalls: [],
  finishReason: 'stop',
  usage: USAGE,
});

/** Every tool result the model has been sent so far, parsed, in order. */
export const toolResults = (turn: ScriptedTurn): unknown[] =>
  turn.messages
    .filter((message): message is Extract<ChatMessage, { role: 'tool' }> => message.role === 'tool')
    .map((message) => JSON.parse(message.content) as unknown);
