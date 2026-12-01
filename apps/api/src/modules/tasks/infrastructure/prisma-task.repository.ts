import { Injectable } from '@nestjs/common';
import { Prisma, type Task as TaskRow } from '@prisma/client';
import { ConflictError, TaskId, UserId, type WorkspaceScope } from '../../../shared/kernel';
import { RequestContextService } from '../../../shared/request-context/request-context.module';
import { PrismaService } from '../../../shared/persistence/prisma.service';
import { Task, type TaskStatus, TASK_STATUSES } from '../domain/task.entity';
import {
  TaskRepository,
  type TaskPage,
  type TaskQuery,
} from '../application/ports/task.repository';

const toTask = (row: TaskRow): Task =>
  Task.fromSnapshot({
    id: TaskId(row.id),
    ownerId: UserId(row.ownerId),
    title: row.title,
    description: row.description,
    status: row.status,
    priority: row.priority,
    dueAt: row.dueAt,
    completedAt: row.completedAt,
    createdFromActionItemId: row.createdFromActionItemId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });

/** The columns a save writes on both create and update. */
type TaskColumns = Pick<
  TaskRow,
  'title' | 'description' | 'status' | 'priority' | 'dueAt' | 'completedAt' | 'updatedAt'
>;

@Injectable()
export class PrismaTaskRepository extends TaskRepository {
  constructor(
    private readonly prisma: PrismaService,
    private readonly context: RequestContextService,
  ) {
    super();
  }

  /**
   * The scope predicate. EVERY query in this file starts from it.
   *
   * Written once and reused rather than repeated inline, so the security
   * filter cannot be dropped from one method during a refactor while the
   * others keep it — the failure that would look like a working feature.
   */
  private owned(scope: WorkspaceScope): { ownerId: string } {
    return { ownerId: scope.subjectUserId };
  }

  async findById(scope: WorkspaceScope, id: TaskId): Promise<Task | null> {
    // findFirst, not findUnique: the owner predicate must be part of the query
    // rather than a check performed after the row comes back. Fetch-then-check
    // works until someone forgets the check.
    const row = await this.prisma.task.findFirst({ where: { id, ...this.owned(scope) } });
    return row === null ? null : toTask(row);
  }

  async findByActionItem(scope: WorkspaceScope, actionItemId: string): Promise<Task | null> {
    const row = await this.prisma.task.findFirst({
      where: { createdFromActionItemId: actionItemId, ...this.owned(scope) },
    });
    return row === null ? null : toTask(row);
  }

  async search(scope: WorkspaceScope, query: TaskQuery): Promise<TaskPage> {
    const filter = query.filter ?? {};

    const where: Prisma.TaskWhereInput = {
      ...this.owned(scope),
      ...(filter.status === undefined ? {} : { status: { in: [...filter.status] } }),
      ...(filter.priority === undefined ? {} : { priority: { in: [...filter.priority] } }),
      ...(filter.overdueOnly === true
        ? { status: { in: ['TODO', 'IN_PROGRESS'] }, dueAt: { lt: new Date() } }
        : {}),
      ...(filter.search === undefined || filter.search.trim() === ''
        ? {}
        : {
            // Keyword matching only. Semantic search over tasks arrives in
            // Phase 5 and will run through the search module, not here.
            OR: [
              { title: { contains: filter.search, mode: 'insensitive' } },
              { description: { contains: filter.search, mode: 'insensitive' } },
            ],
          }),
    };

    const direction = query.direction ?? 'asc';
    const sortBy = query.sortBy ?? 'createdAt';

    const orderBy: Prisma.TaskOrderByWithRelationInput[] =
      sortBy === 'priority'
        ? /**
           * Postgres orders an enum by its DECLARED order, not alphabetically —
           * which is the whole reason `TaskPriority` is declared
           * LOW → MEDIUM → HIGH → URGENT. Sorting that descending gives
           * most-urgent-first, so "ascending priority" (the intuitive reading:
           * URGENT at the top) inverts the SQL direction.
           *
           * Ordering by the column as a string would give HIGH, LOW, MEDIUM,
           * URGENT — an ordering nobody wants and one a test would catch only
           * if it used more than two priorities.
           */
          [{ priority: direction === 'asc' ? 'desc' : 'asc' }, { createdAt: 'desc' }]
        : sortBy === 'dueAt'
          ? // Undated tasks sort last regardless of direction: a task with no
            // deadline is not "due first".
            [{ dueAt: { sort: direction, nulls: 'last' } }, { createdAt: 'desc' }]
          : [{ [sortBy]: direction }];

    // One round trip for both. Running them separately lets a concurrent write
    // land between, producing a page count that disagrees with the page.
    const [items, total] = await this.prisma.$transaction([
      this.prisma.task.findMany({ where, orderBy, take: query.limit, skip: query.offset }),
      this.prisma.task.count({ where }),
    ]);

    return { items: items.map(toTask), total };
  }

  /**
   * Upsert plus the transactional outbox (§3.2).
   *
   * Domain events are written in the SAME transaction as the row that produced
   * them. Publishing to a queue directly from here would mean a rolled-back
   * transaction could still leave a job enqueued, and the worker would then
   * process a task that does not exist. Phase 4 adds the relay that drains
   * this table; until then the events accumulate harmlessly and are already
   * correct.
   */
  async save(scope: WorkspaceScope, task: Task): Promise<void> {
    const events = task.pullEvents();

    const data: TaskColumns = {
      title: task.title,
      description: task.description,
      status: task.status,
      priority: task.priority,
      dueAt: task.dueAt,
      completedAt: task.completedAt,
      updatedAt: task.updatedAt,
    };

    try {
      await this.writeWithEvents(scope, task, events, data);
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002' &&
        // Postgres reports the column or the constraint name, depending on
        // the Prisma version; both contain the column.
        /created_from_action_item_id|createdFromActionItemId/.test(String(error.meta?.['target']))
      ) {
        throw new ConflictError(
          'A task was already created from this action item',
          'tasks.action_item_already_linked',
        );
      }
      throw error;
    }
  }

  private async writeWithEvents(
    scope: WorkspaceScope,
    task: Task,
    events: ReturnType<Task['pullEvents']>,
    data: TaskColumns,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.task.upsert({
        // The owner is part of the create payload and never part of an update,
        // so a save can neither move a task between workspaces nor overwrite a
        // row belonging to someone else.
        where: { id: task.id },
        create: {
          id: task.id,
          ownerId: scope.subjectUserId,
          createdFromActionItemId: task.createdFromActionItemId,
          createdAt: task.createdAt,
          ...data,
        },
        update: data,
      });

      if (events.length > 0) {
        await tx.outboxEvent.createMany({
          data: events.map((event) => ({
            eventName: event.eventName,
            aggregateType: 'Task',
            aggregateId: task.id,
            payload: JSON.parse(JSON.stringify(event)) as Prisma.InputJsonValue,
            correlationId: this.context.correlationId ?? null,
            occurredAt: event.occurredAt,
          })),
        });
      }
    });
  }

  /**
   * Delete, and tell the search index about it — in one transaction.
   *
   * The event is written HERE rather than recorded on the aggregate because
   * after a delete there is no aggregate to record it on. Two statements in one
   * transaction is what stops a deleted task lingering in search results
   * because the row vanished and the notification did not.
   */
  async delete(scope: WorkspaceScope, id: TaskId): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // deleteMany, not delete: `delete` throws when nothing matches, and the
      // scope predicate means "no match" is the ordinary answer for another
      // person's task — not an exceptional condition.
      const { count } = await tx.task.deleteMany({ where: { id, ownerId: scope.subjectUserId } });
      if (count === 0) return false;

      await tx.outboxEvent.create({
        data: {
          eventName: 'tasks.deleted',
          aggregateType: 'Task',
          aggregateId: id,
          payload: { taskId: id, ownerId: scope.subjectUserId },
          correlationId: this.context.correlationId ?? null,
        },
      });
      return true;
    });
  }

  async countByStatus(scope: WorkspaceScope): Promise<Record<TaskStatus, number>> {
    const grouped = await this.prisma.task.groupBy({
      by: ['status'],
      where: this.owned(scope),
      _count: { _all: true },
    });

    // Seeded with every status at zero, so callers get a complete record and
    // never have to distinguish "none" from "absent".
    const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<
      TaskStatus,
      number
    >;
    for (const row of grouped) counts[row.status] = row._count._all;
    return counts;
  }
}
