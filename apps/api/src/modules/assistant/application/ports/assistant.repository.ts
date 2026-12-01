import type { WorkspaceScope } from '../../../../shared/kernel';
import type { Citation } from '../runtime/agent';
import type { PendingActionDraft, ProposedAction } from '../runtime/pending-action';

export interface Conversation {
  readonly id: string;
  readonly actorId: string;
  readonly subjectUserId: string;
  readonly title: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface Delegation {
  readonly agent: string;
  readonly query: string;
  readonly ok: boolean;
  readonly durationMs: number;
}

export interface StoredMessage {
  readonly id: string;
  readonly role: 'USER' | 'ASSISTANT';
  readonly content: string;
  readonly citations: readonly Citation[];
  readonly delegations: readonly Delegation[];
  readonly createdAt: Date;
}

export type PendingActionStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'FAILED';

export type StoredPendingAction = PendingActionDraft & {
  readonly id: string;
  readonly conversationId: string;
  readonly status: PendingActionStatus;
  readonly result: Readonly<Record<string, unknown>> | null;
  readonly createdAt: Date;
  readonly resolvedAt: Date | null;
};

export interface UsageRow {
  readonly actorId: string;
  readonly conversationId: string | null;
  readonly agent: string;
  readonly ok: boolean;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly durationMs: number;
  readonly delegations: number;
}

export interface AgentUsageSummary {
  readonly agent: string;
  readonly runs: number;
  readonly failures: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cachedTokens: number;
  readonly averageDurationMs: number;
}

/**
 * Conversations are reachable only through a scope, and only by the SAME
 * actor and subject that created them: `findConversation(scope, id)` matches
 * on both. An HR conversation about an employee is invisible to that employee
 * and cannot be continued under a different subject.
 */
export abstract class AssistantRepository {
  abstract createConversation(scope: WorkspaceScope, title: string): Promise<Conversation>;
  abstract findConversation(scope: WorkspaceScope, id: string): Promise<Conversation | null>;
  abstract listConversations(scope: WorkspaceScope, limit: number): Promise<readonly Conversation[]>;
  abstract deleteConversation(scope: WorkspaceScope, id: string): Promise<boolean>;

  /** Most recent last. */
  abstract recentMessages(conversationId: string, limit: number): Promise<readonly StoredMessage[]>;
  abstract appendMessage(
    conversationId: string,
    message: Omit<StoredMessage, 'id' | 'createdAt'>,
  ): Promise<StoredMessage>;

  abstract savePendingActions(conversationId: string, actions: readonly ProposedAction[]): Promise<void>;
  abstract listPendingActions(conversationId: string): Promise<readonly StoredPendingAction[]>;
  /** Scoped like a conversation: through the actor and subject of the one that proposed it. */
  abstract findPendingAction(scope: WorkspaceScope, id: string): Promise<StoredPendingAction | null>;
  /**
   * Moves a PENDING action to CONFIRMED or CANCELLED. Returns false if it was
   * no longer pending — the compare-and-set that stops a double click running
   * it twice.
   */
  abstract claimPendingAction(id: string, status: 'CONFIRMED' | 'CANCELLED'): Promise<boolean>;
  abstract resolvePendingAction(
    id: string,
    status: Exclude<PendingActionStatus, 'PENDING'>,
    result: Record<string, unknown> | null,
  ): Promise<void>;

  abstract recordUsage(row: UsageRow): Promise<void>;
  abstract tokensUsedSince(actorId: string, since: Date): Promise<number>;
  abstract usageSummary(since: Date): Promise<{
    readonly agents: readonly AgentUsageSummary[];
    readonly turns: number;
    readonly averageDelegationsPerTurn: number;
  }>;
}

/**
 * The assistant's switches, as a port so tests can turn the feature off or
 * shrink the quota without touching process-wide configuration.
 */
export abstract class AssistantSettings {
  /** Off: every chat route answers 404 — the Phase 8 release gate. */
  abstract readonly enabled: boolean;
  /** Prompt + completion tokens one person may spend per UTC day (§3.4). */
  abstract readonly dailyTokenLimit: number;
}
