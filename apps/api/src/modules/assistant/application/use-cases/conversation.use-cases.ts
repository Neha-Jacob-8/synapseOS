import { Injectable, Logger } from '@nestjs/common';
import {
  Clock,
  ConflictError,
  NotFoundError,
  RateLimitedError,
  TaskId,
  type WorkspaceScope,
} from '../../../../shared/kernel';
import {
  ChangeTaskStatusUseCase,
  CreateTaskUseCase,
  UpdateTaskUseCase,
} from '../../../tasks/tasks.module';
import { AgentCatalog, requestContext } from '../agents/agent-catalog';
import { buildOrchestrator, type Delegate } from '../orchestrator/orchestrator';
import type { ChatMessage } from '../ports/chat-model.port';
import {
  AssistantRepository,
  AssistantSettings,
  type Conversation,
  type Delegation,
  type StoredMessage,
  type StoredPendingAction,
} from '../ports/assistant.repository';
import type { AgentName, Citation } from '../runtime/agent';
import { AgentRunner, type AgentRunResult } from '../runtime/agent-runner';
import type { ProposedAction } from '../runtime/pending-action';

/** §3.1 guardrails. */
export const MAX_DELEGATIONS_PER_STEP = 4;
export const MAX_DELEGATIONS_PER_TURN = 6;
export const DELEGATION_TIMEOUT_MS = 30_000;

/** How much conversation the orchestrator re-reads each turn. */
const HISTORY_MESSAGES = 20;
const HISTORY_CHARACTERS = 24_000;
/** Citations shown under one reply. */
const MAX_REPLY_CITATIONS = 10;

export type TurnEvent =
  | { readonly type: 'delegation_started'; readonly agent: AgentName; readonly query: string }
  | {
      readonly type: 'delegation_finished';
      readonly agent: AgentName;
      readonly ok: boolean;
      readonly durationMs: number;
    };

export interface TurnResult {
  readonly conversation: Conversation;
  readonly reply: StoredMessage;
  readonly pendingActions: readonly StoredPendingAction[];
}

/** A validated turn, ready to run. Split so a stream only opens once nothing can fail with a plain HTTP error. */
export interface Turn {
  readonly conversation: Conversation;
  readonly userMessage: StoredMessage;
  run(onEvent?: (event: TurnEvent) => void): Promise<TurnResult>;
}

const startOfUtcDay = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

class DelegationTimeout extends Error {}

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DelegationTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });

/**
 * One user message → one assistant reply (§3.1, Phase 8).
 *
 * SCOPE PROPAGATION. `scope` is the object the guard authorized. It is passed,
 * unchanged, into every `catalog.build(agent, scope)` this turn makes — the
 * orchestrator itself never holds it. There is no code here that derives,
 * widens or swaps a scope; the assistant-chat spec asserts every sub-agent
 * received this exact instance.
 */
@Injectable()
export class ConverseUseCase {
  private readonly logger = new Logger(ConverseUseCase.name);

  constructor(
    private readonly repository: AssistantRepository,
    private readonly settings: AssistantSettings,
    private readonly catalog: AgentCatalog,
    private readonly runner: AgentRunner,
    private readonly clock: Clock,
  ) {}

  async begin(
    scope: WorkspaceScope,
    input: { readonly conversationId?: string | undefined; readonly message: string },
  ): Promise<Turn> {
    if (!this.settings.enabled) throw new NotFoundError('Route', 'http.not_found');

    const used = await this.repository.tokensUsedSince(scope.actorUserId, startOfUtcDay(this.clock.now()));
    if (used >= this.settings.dailyTokenLimit) {
      throw new RateLimitedError(
        'You have reached today\'s assistant limit. It resets at midnight UTC.',
        'assistant.daily_limit_reached',
        { limit: this.settings.dailyTokenLimit },
      );
    }

    let conversation: Conversation | null;
    if (input.conversationId === undefined) {
      conversation = await this.repository.createConversation(scope, titleFrom(input.message));
    } else {
      conversation = await this.repository.findConversation(scope, input.conversationId);
      if (conversation === null) {
        throw new NotFoundError('Conversation', 'assistant.conversation_not_found');
      }
    }

    // History is read BEFORE this message is stored, so it is not doubled.
    const history = toHistory(await this.repository.recentMessages(conversation.id, HISTORY_MESSAGES));
    const userMessage = await this.repository.appendMessage(conversation.id, {
      role: 'USER',
      content: input.message,
      citations: [],
      delegations: [],
    });

    const active = conversation;
    return {
      conversation: active,
      userMessage,
      run: (onEvent) => this.run(scope, active, input.message, history, onEvent ?? (() => undefined)),
    };
  }

  private async run(
    scope: WorkspaceScope,
    conversation: Conversation,
    message: string,
    history: ChatMessage[],
    onEvent: (event: TurnEvent) => void,
  ): Promise<TurnResult> {
    const context =
      requestContext(this.clock.now()) +
      (scope.isSelf
        ? ''
        : '\nThis is an HR reviewer working in another employee\'s workspace under audited elevated access. ' +
          '"My" and "I" in the question refer to that employee\'s workspace.');

    const delegations: Delegation[] = [];
    const proposed: ProposedAction[] = [];
    const citations = new Map<string, Citation>();
    let count = 0;

    const delegate: Delegate = async (agent, query) => {
      count += 1;
      if (count > MAX_DELEGATIONS_PER_TURN) {
        return {
          ok: false,
          answer:
            'Delegation limit reached for this message. Answer with what you already have and ' +
            'suggest the user ask a narrower question.',
          proposedChanges: [],
        };
      }

      onEvent({ type: 'delegation_started', agent, query });
      const started = Date.now();
      // The guard's scope object, unchanged (§3.1).
      const subAgent = this.catalog.build(agent, scope);

      let result: AgentRunResult | null = null;
      let failure = '';
      try {
        result = await withTimeout(this.runner.run(subAgent, query, { context }), DELEGATION_TIMEOUT_MS);
      } catch (error) {
        failure =
          error instanceof DelegationTimeout
            ? `The ${agent} specialist did not answer within ${DELEGATION_TIMEOUT_MS / 1000} seconds.`
            : `The ${agent} specialist failed.`;
        if (!(error instanceof DelegationTimeout)) {
          this.logger.error({ err: error, agent, conversationId: conversation.id }, 'Delegation failed');
        }
      }

      const durationMs = Date.now() - started;
      const ok = result?.ok ?? false;
      // Logged in full, so a confused answer can be traced to the exact query
      // the specialist received (§3.1).
      this.logger.log({ conversationId: conversation.id, agent, query, ok, durationMs }, 'Delegation');
      delegations.push({ agent, query, ok, durationMs });
      onEvent({ type: 'delegation_finished', agent, ok, durationMs });

      if (result === null) return { ok: false, answer: failure, proposedChanges: [] };

      await this.repository.recordUsage({
        actorId: scope.actorUserId,
        conversationId: conversation.id,
        agent,
        ok,
        ...result.usage,
        durationMs,
        delegations: 0,
      });
      proposed.push(...result.pendingActions);
      for (const citation of result.citations) citations.set(`${citation.type}:${citation.id}`, citation);

      return {
        ok,
        answer: result.answer,
        proposedChanges: result.pendingActions.map((action) => action.summary),
      };
    };

    const orchestrated = await this.runner.run(buildOrchestrator(delegate), message, {
      context,
      history,
      maxToolCallsPerTurn: MAX_DELEGATIONS_PER_STEP,
    });

    await this.repository.recordUsage({
      actorId: scope.actorUserId,
      conversationId: conversation.id,
      agent: 'orchestrator',
      ok: orchestrated.ok,
      ...orchestrated.usage,
      durationMs: orchestrated.durationMs,
      delegations: delegations.length,
    });

    await this.repository.savePendingActions(conversation.id, proposed);
    const reply = await this.repository.appendMessage(conversation.id, {
      role: 'ASSISTANT',
      content: orchestrated.answer,
      citations: [...citations.values()].slice(0, MAX_REPLY_CITATIONS),
      delegations,
    });

    const proposedIds = new Set(proposed.map((action) => action.id));
    const pendingActions = (await this.repository.listPendingActions(conversation.id)).filter((action) =>
      proposedIds.has(action.id),
    );
    return { conversation, reply, pendingActions };
  }
}

@Injectable()
export class ListConversationsUseCase {
  constructor(
    private readonly repository: AssistantRepository,
    private readonly settings: AssistantSettings,
  ) {}

  execute(scope: WorkspaceScope): Promise<readonly Conversation[]> {
    if (!this.settings.enabled) throw new NotFoundError('Route', 'http.not_found');
    return this.repository.listConversations(scope, 50);
  }
}

@Injectable()
export class GetConversationUseCase {
  constructor(
    private readonly repository: AssistantRepository,
    private readonly settings: AssistantSettings,
  ) {}

  async execute(
    scope: WorkspaceScope,
    id: string,
  ): Promise<{
    conversation: Conversation;
    messages: readonly StoredMessage[];
    pendingActions: readonly StoredPendingAction[];
  }> {
    if (!this.settings.enabled) throw new NotFoundError('Route', 'http.not_found');
    const conversation = await this.repository.findConversation(scope, id);
    if (conversation === null) throw new NotFoundError('Conversation', 'assistant.conversation_not_found');
    return {
      conversation,
      messages: await this.repository.recentMessages(id, 500),
      pendingActions: await this.repository.listPendingActions(id),
    };
  }
}

@Injectable()
export class DeleteConversationUseCase {
  constructor(
    private readonly repository: AssistantRepository,
    private readonly settings: AssistantSettings,
  ) {}

  async execute(scope: WorkspaceScope, id: string): Promise<void> {
    if (!this.settings.enabled) throw new NotFoundError('Route', 'http.not_found');
    if (!(await this.repository.deleteConversation(scope, id))) {
      throw new NotFoundError('Conversation', 'assistant.conversation_not_found');
    }
  }
}

/**
 * The write-confirmation gate (§3.1). An agent's proposal becomes a change
 * only here, on an explicit request from the same actor and subject, and it
 * runs under THIS request's scope through the tasks module's own use cases —
 * the same ones the task screens use.
 */
@Injectable()
export class ResolvePendingActionUseCase {
  constructor(
    private readonly repository: AssistantRepository,
    private readonly settings: AssistantSettings,
    private readonly createTask: CreateTaskUseCase,
    private readonly updateTask: UpdateTaskUseCase,
    private readonly changeStatus: ChangeTaskStatusUseCase,
  ) {}

  async confirm(scope: WorkspaceScope, id: string): Promise<StoredPendingAction> {
    const action = await this.claim(scope, id, 'CONFIRMED');

    const outcome = await this.perform(scope, action);
    if (outcome.ok) {
      await this.repository.resolvePendingAction(id, 'CONFIRMED', { taskId: outcome.taskId });
    } else {
      await this.repository.resolvePendingAction(id, 'FAILED', { error: outcome.error });
    }
    return this.reload(scope, id);
  }

  async cancel(scope: WorkspaceScope, id: string): Promise<StoredPendingAction> {
    await this.claim(scope, id, 'CANCELLED');
    return this.reload(scope, id);
  }

  private async claim(
    scope: WorkspaceScope,
    id: string,
    to: 'CONFIRMED' | 'CANCELLED',
  ): Promise<StoredPendingAction> {
    if (!this.settings.enabled) throw new NotFoundError('Route', 'http.not_found');
    const action = await this.repository.findPendingAction(scope, id);
    if (action === null) throw new NotFoundError('Pending action', 'assistant.pending_action_not_found');
    if (action.status !== 'PENDING' || !(await this.repository.claimPendingAction(id, to))) {
      throw new ConflictError(
        `This change was already ${action.status.toLowerCase()}`,
        'assistant.pending_action_resolved',
      );
    }
    return action;
  }

  private async reload(scope: WorkspaceScope, id: string): Promise<StoredPendingAction> {
    const action = await this.repository.findPendingAction(scope, id);
    if (action === null) throw new NotFoundError('Pending action', 'assistant.pending_action_not_found');
    return action;
  }

  private async perform(
    scope: WorkspaceScope,
    action: StoredPendingAction,
  ): Promise<{ ok: true; taskId: string } | { ok: false; error: string }> {
    const result = await (() => {
      switch (action.kind) {
        case 'create_task':
          return this.createTask.execute(scope, {
            title: action.args.title,
            description: action.args.description,
            ...(action.args.priority === null ? {} : { priority: action.args.priority }),
            dueAt: action.args.dueAt === null ? null : new Date(action.args.dueAt),
          });
        case 'update_task_priority':
          return this.updateTask.execute(scope, TaskId(action.args.taskId), { priority: action.args.priority });
        case 'complete_task':
          return this.changeStatus.execute(scope, TaskId(action.args.taskId), 'DONE');
      }
    })();
    return result.isOk()
      ? { ok: true, taskId: result.unwrap().id }
      : { ok: false, error: result.unwrapErr().message };
  }
}

@Injectable()
export class GetAssistantUsageUseCase {
  constructor(
    private readonly repository: AssistantRepository,
    private readonly clock: Clock,
  ) {}

  execute(days: number) {
    const since = new Date(this.clock.now().getTime() - days * 24 * 60 * 60 * 1000);
    return this.repository.usageSummary(since);
  }
}

const titleFrom = (message: string): string => {
  const flat = message.replace(/\s+/g, ' ').trim();
  return flat.length <= 80 ? flat : `${flat.slice(0, 77).trimEnd()}...`;
};

/**
 * Past turns as plain user/assistant text. Older turns are dropped first once
 * the history passes its budget — the orchestrator only needs enough to
 * resolve "that" and "last week", and sub-agents never see any of it.
 */
const toHistory = (messages: readonly StoredMessage[]): ChatMessage[] => {
  const kept: ChatMessage[] = [];
  let size = 0;
  for (const message of [...messages].reverse()) {
    size += message.content.length;
    if (size > HISTORY_CHARACTERS) break;
    kept.unshift({ role: message.role === 'USER' ? 'user' : 'assistant', content: message.content });
  }
  return kept;
};
