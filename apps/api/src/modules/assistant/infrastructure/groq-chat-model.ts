import { Injectable, Logger } from '@nestjs/common';
import Groq, { APIError } from 'groq-sdk';
import type { ChatCompletionCreateParamsNonStreaming } from 'groq-sdk/resources/chat/completions';
import { AppConfig } from '../../../shared/config/config.module';
import {
  ChatModel,
  ChatModelError,
  type ChatCompletion,
  type ChatMessage,
  type Effort,
  type ToolSpec,
} from '../application/ports/chat-model.port';

type GroqMessage = Groq.Chat.Completions.ChatCompletionMessageParam;
type GroqTool = Groq.Chat.Completions.ChatCompletionTool;

/**
 * The assistant's model, on Groq.
 *
 * `gpt-oss-120b` because it is the model on this account with dependable
 * tool calling, and it takes a per-request `reasoning_effort` — which is what
 * the per-agent effort tiers in §3.4 map onto. The model id is configuration
 * (ASSISTANT_MODEL): Groq retires models, and that must not need a deploy.
 */
@Injectable()
export class GroqChatModel extends ChatModel {
  private readonly logger = new Logger(GroqChatModel.name);
  private readonly client: Groq | null;
  private readonly model: string;

  constructor(config: AppConfig) {
    super();
    const apiKey = config.get('GROQ_API_KEY');
    this.model = config.get('ASSISTANT_MODEL');
    // The SDK's own retries cover 429/5xx; 30 s bounds one call well inside
    // the orchestrator's per-agent budget.
    this.client = apiKey === undefined ? null : new Groq({ apiKey, timeout: 30_000, maxRetries: 2 });
    if (this.client === null) this.logger.warn('GROQ_API_KEY is not set; the assistant is disabled');
  }

  get isAvailable(): boolean {
    return this.client !== null;
  }

  async complete(input: {
    messages: readonly ChatMessage[];
    tools: readonly ToolSpec[];
    effort: Effort;
    maxTokens?: number;
  }): Promise<ChatCompletion> {
    const client = this.client;
    if (client === null) throw new ChatModelError('The assistant is not configured', 'unavailable');

    const request: ChatCompletionCreateParamsNonStreaming = {
      model: this.model,
      messages: input.messages.map(toGroqMessage),
      ...(input.tools.length === 0
        ? {}
        : { tools: input.tools.map(toGroqTool), tool_choice: 'auto' as const, parallel_tool_calls: true }),
      reasoning_effort: input.effort,
      // Reasoning tokens count against this, so it is generous (§3.1).
      max_completion_tokens: input.maxTokens ?? 8_000,
      temperature: 0.2,
    };

    let response;
    try {
      response = await client.chat.completions.create(request);
    } catch (error) {
      // A malformed tool call is rejected by Groq with 400 `tool_use_failed`.
      // It is the model's mistake rather than the request's, and usually not
      // repeated — one retry, then it is a failure like any other.
      if (error instanceof APIError && error.status === 400 && /tool_use_failed/.test(error.message)) {
        try {
          response = await client.chat.completions.create(request);
        } catch (retryError) {
          throw toChatModelError(retryError);
        }
      } else {
        throw toChatModelError(error);
      }
    }

    const choice = response.choices[0];
    const usage = response.usage as
      | (Groq.CompletionUsage & { prompt_tokens_details?: { cached_tokens?: number } | null })
      | undefined;

    return {
      content: choice?.message.content ?? null,
      toolCalls: (choice?.message.tool_calls ?? []).map((call) => ({
        id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      })),
      finishReason: toFinishReason(choice?.finish_reason),
      usage: {
        promptTokens: usage?.prompt_tokens ?? 0,
        completionTokens: usage?.completion_tokens ?? 0,
        cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
      },
    };
  }
}

const toGroqMessage = (message: ChatMessage): GroqMessage => {
  switch (message.role) {
    case 'system':
    case 'user':
      return { role: message.role, content: message.content };
    case 'tool':
      return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: message.content,
        ...(message.toolCalls === undefined || message.toolCalls.length === 0
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: 'function' as const,
                function: { name: call.name, arguments: call.arguments },
              })),
            }),
      };
  }
};

const toGroqTool = (tool: ToolSpec): GroqTool => ({
  type: 'function',
  function: { name: tool.name, description: tool.description, parameters: { ...tool.parameters } },
});

const toFinishReason = (reason: string | null | undefined): ChatCompletion['finishReason'] => {
  switch (reason) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'refused';
    default:
      return 'other';
  }
};

const toChatModelError = (error: unknown): Error => {
  if (!(error instanceof APIError)) return error instanceof Error ? error : new Error(String(error));
  if (error.status === 429) return new ChatModelError('rate limited, try again shortly', 'rate_limited');
  if (error.status === 401 || error.status === 403 || error.status === 404) {
    return new ChatModelError('the model rejected the request configuration', 'rejected');
  }
  return new ChatModelError('the model service is unavailable', 'unavailable');
};
