import { Injectable } from '@nestjs/common';
import {
  Prisma,
  type AssistantConversation as ConversationRow,
  type AssistantMessage as MessageRow,
  type AssistantPendingAction as PendingActionRow,
} from '@prisma/client';
import type { WorkspaceScope } from '../../../shared/kernel';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import {
  AssistantRepository,
  type AgentUsageSummary,
  type Conversation,
  type Delegation,
  type StoredMessage,
  type StoredPendingAction,
  type UsageRow,
} from '../application/ports/assistant.repository';
import type { Citation } from '../application/runtime/agent';
import type { ProposedAction } from '../application/runtime/pending-action';

const toConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  actorId: row.actorId,
  subjectUserId: row.subjectUserId,
  title: row.title,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toMessage = (row: MessageRow): StoredMessage => ({
  id: row.id,
  role: row.role,
  content: row.content,
  citations: (Array.isArray(row.citations) ? row.citations : []) as unknown as Citation[],
  delegations: (Array.isArray(row.delegations) ? row.delegations : []) as unknown as Delegation[],
  createdAt: row.createdAt,
});

const toPendingAction = (row: PendingActionRow): StoredPendingAction =>
  ({
    id: row.id,
    conversationId: row.conversationId,
    kind: row.kind,
    summary: row.summary,
    args: row.args,
    status: row.status,
    result: (row.result ?? null) as Record<string, unknown> | null,
    createdAt: row.createdAt,
    resolvedAt: row.resolvedAt,
  }) as unknown as StoredPendingAction;

@Injectable()
export class PrismaAssistantRepository extends AssistantRepository {
  constructor(private readonly prisma: PrismaService) {
    super();
  }

  /** The (actor, subject) pair every conversation read is matched on. */
  private owned(scope: WorkspaceScope) {
    return { actorId: scope.actorUserId, subjectUserId: scope.subjectUserId };
  }

  async createConversation(scope: WorkspaceScope, title: string): Promise<Conversation> {
    return toConversation(
      await this.prisma.assistantConversation.create({ data: { ...this.owned(scope), title } }),
    );
  }

  async findConversation(scope: WorkspaceScope, id: string): Promise<Conversation | null> {
    const row = await this.prisma.assistantConversation.findFirst({ where: { id, ...this.owned(scope) } });
    return row === null ? null : toConversation(row);
  }

  async listConversations(scope: WorkspaceScope, limit: number): Promise<readonly Conversation[]> {
    const rows = await this.prisma.assistantConversation.findMany({
      where: this.owned(scope),
      orderBy: { updatedAt: 'desc' },
      take: limit,
    });
    return rows.map(toConversation);
  }

  async deleteConversation(scope: WorkspaceScope, id: string): Promise<boolean> {
    const { count } = await this.prisma.assistantConversation.deleteMany({ where: { id, ...this.owned(scope) } });
    return count > 0;
  }

  async recentMessages(conversationId: string, limit: number): Promise<readonly StoredMessage[]> {
    const rows = await this.prisma.assistantMessage.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.reverse().map(toMessage);
  }

  async appendMessage(
    conversationId: string,
    message: Omit<StoredMessage, 'id' | 'createdAt'>,
  ): Promise<StoredMessage> {
    const [row] = await this.prisma.$transaction([
      this.prisma.assistantMessage.create({
        data: {
          conversationId,
          role: message.role,
          content: message.content,
          citations: message.citations as unknown as Prisma.InputJsonValue,
          delegations: message.delegations as unknown as Prisma.InputJsonValue,
        },
      }),
      // Touch the conversation so the list orders by last activity.
      this.prisma.assistantConversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      }),
    ]);
    return toMessage(row);
  }

  async savePendingActions(conversationId: string, actions: readonly ProposedAction[]): Promise<void> {
    if (actions.length === 0) return;
    await this.prisma.assistantPendingAction.createMany({
      data: actions.map((action) => ({
        id: action.id,
        conversationId,
        kind: action.kind,
        summary: action.summary,
        args: action.args as unknown as Prisma.InputJsonValue,
      })),
    });
  }

  async listPendingActions(conversationId: string): Promise<readonly StoredPendingAction[]> {
    const rows = await this.prisma.assistantPendingAction.findMany({
      where: { conversationId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(toPendingAction);
  }

  async findPendingAction(scope: WorkspaceScope, id: string): Promise<StoredPendingAction | null> {
    const row = await this.prisma.assistantPendingAction.findFirst({
      where: { id, conversation: this.owned(scope) },
    });
    return row === null ? null : toPendingAction(row);
  }

  async claimPendingAction(id: string, status: 'CONFIRMED' | 'CANCELLED'): Promise<boolean> {
    const { count } = await this.prisma.assistantPendingAction.updateMany({
      where: { id, status: 'PENDING' },
      data: { status, resolvedAt: new Date() },
    });
    return count === 1;
  }

  async resolvePendingAction(
    id: string,
    status: 'CONFIRMED' | 'CANCELLED' | 'FAILED',
    result: Record<string, unknown> | null,
  ): Promise<void> {
    await this.prisma.assistantPendingAction.update({
      where: { id },
      data: {
        status,
        result: result === null ? Prisma.DbNull : (result as Prisma.InputJsonValue),
        resolvedAt: new Date(),
      },
    });
  }

  async recordUsage(row: UsageRow): Promise<void> {
    await this.prisma.assistantUsage.create({ data: { ...row } });
  }

  async tokensUsedSince(actorId: string, since: Date): Promise<number> {
    const totals = await this.prisma.assistantUsage.aggregate({
      where: { actorId, createdAt: { gte: since } },
      _sum: { promptTokens: true, completionTokens: true },
    });
    return (totals._sum.promptTokens ?? 0) + (totals._sum.completionTokens ?? 0);
  }

  async usageSummary(since: Date) {
    const groups = await this.prisma.assistantUsage.groupBy({
      by: ['agent'],
      where: { createdAt: { gte: since } },
      _count: { _all: true },
      _sum: { promptTokens: true, completionTokens: true, cachedTokens: true },
      _avg: { durationMs: true },
    });
    const failures = await this.prisma.assistantUsage.groupBy({
      by: ['agent'],
      where: { createdAt: { gte: since }, ok: false },
      _count: { _all: true },
    });
    const turns = await this.prisma.assistantUsage.aggregate({
      where: { createdAt: { gte: since }, agent: 'orchestrator' },
      _count: { _all: true },
      _avg: { delegations: true },
    });

    const failed = new Map(failures.map((group) => [group.agent, group._count._all]));
    const agents: AgentUsageSummary[] = groups
      .map((group) => ({
        agent: group.agent,
        runs: group._count._all,
        failures: failed.get(group.agent) ?? 0,
        promptTokens: group._sum.promptTokens ?? 0,
        completionTokens: group._sum.completionTokens ?? 0,
        cachedTokens: group._sum.cachedTokens ?? 0,
        averageDurationMs: Math.round(group._avg.durationMs ?? 0),
      }))
      .sort((a, b) => a.agent.localeCompare(b.agent));

    return {
      agents,
      turns: turns._count._all,
      averageDelegationsPerTurn: Math.round((turns._avg.delegations ?? 0) * 100) / 100,
    };
  }
}
