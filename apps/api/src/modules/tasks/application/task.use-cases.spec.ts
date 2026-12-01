import { beforeEach, describe, expect, it } from 'vitest';
import {
  AccessPolicy,
  AuditTrail,
  FixedClock,
  SequentialIdGenerator,
  SubjectDirectory,
  TaskId,
  UserId,
  WorkspaceScope,
  type AuditRecord,
  type ElevatedAccessRecord,
  type Role,
} from '../../../shared/kernel';
import { Task } from '../domain/task.entity';
import {
  TaskRepository,
  type TaskPage,
  type TaskQuery,
} from './ports/task.repository';
import {
  ChangeTaskStatusUseCase,
  CreateTaskUseCase,
  DeleteTaskUseCase,
  GetTaskUseCase,
  UpdateTaskUseCase,
} from './use-cases/task.use-cases';

/**
 * Use-case tests with an in-memory repository — no database (Phase 3 exit
 * criterion).
 *
 * The fake below is not a stub that returns whatever the test wants. It
 * enforces the scope predicate exactly as the Prisma implementation does, so
 * these tests genuinely prove the use cases cannot reach across workspaces.
 * A fake that ignored the scope would make every test here pass while the real
 * repository leaked.
 */

const EMPLOYEE = UserId('44444444-4444-4444-8444-444444444444');
const COLLEAGUE = UserId('55555555-5555-4555-8555-555555555555');
const HR = UserId('22222222-2222-4222-8222-222222222222');

class InMemoryTaskRepository extends TaskRepository {
  readonly rows = new Map<string, Task>();

  private owned(scope: WorkspaceScope, task: Task): boolean {
    return task.ownerId === scope.subjectUserId;
  }

  async findById(scope: WorkspaceScope, id: TaskId): Promise<Task | null> {
    const task = this.rows.get(id);
    return task !== undefined && this.owned(scope, task) ? task : null;
  }

  async findByActionItem(scope: WorkspaceScope, actionItemId: string): Promise<Task | null> {
    return (
      [...this.rows.values()].find(
        (task) => this.owned(scope, task) && task.createdFromActionItemId === actionItemId,
      ) ?? null
    );
  }

  async search(scope: WorkspaceScope, query: TaskQuery): Promise<TaskPage> {
    const items = [...this.rows.values()].filter((task) => this.owned(scope, task));
    return { items: items.slice(query.offset, query.offset + query.limit), total: items.length };
  }

  async save(scope: WorkspaceScope, task: Task): Promise<void> {
    const existing = this.rows.get(task.id);
    if (existing !== undefined && !this.owned(scope, existing)) {
      throw new Error('save() escaped its scope — the real repository would have matched no row');
    }
    task.pullEvents();
    this.rows.set(task.id, task);
  }

  async delete(scope: WorkspaceScope, id: TaskId): Promise<boolean> {
    const task = this.rows.get(id);
    if (task === undefined || !this.owned(scope, task)) return false;
    this.rows.delete(id);
    return true;
  }

  async countByStatus(): Promise<Record<'TODO' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED', number>> {
    return { TODO: 0, IN_PROGRESS: 0, DONE: 0, CANCELLED: 0 };
  }
}

class StubAudit extends AuditTrail {
  readonly elevated: ElevatedAccessRecord[] = [];
  async recordElevatedAccess(record: ElevatedAccessRecord): Promise<void> {
    this.elevated.push(record);
  }
  async record(_entry: AuditRecord): Promise<void> {}
}

class StubDirectory extends SubjectDirectory {
  async activeRoleOf(userId: UserId): Promise<Role | null> {
    if (userId === EMPLOYEE || userId === COLLEAGUE) return 'EMPLOYEE';
    if (userId === HR) return 'HR';
    return null;
  }
}

describe('task use cases', () => {
  const clock = new FixedClock(new Date('2026-03-01T09:00:00.000Z'));
  const policy = new AccessPolicy();

  let repository: InMemoryTaskRepository;
  let audit: StubAudit;
  let ids: SequentialIdGenerator;

  /** Real scopes, from the real `authorize()`. Never hand-constructed. */
  const scopeFor = async (
    actorId: UserId,
    role: Role,
    subjectUserId: UserId,
  ): Promise<WorkspaceScope> => {
    const result = await WorkspaceScope.authorize({
      actor: { userId: actorId, role },
      subjectUserId,
      policy,
      directory: new StubDirectory(),
      audit,
    });
    return result.unwrap();
  };

  const create = (scope: WorkspaceScope, title = 'Write the handover note') =>
    new CreateTaskUseCase(repository, clock, ids).execute(scope, { title });

  beforeEach(() => {
    repository = new InMemoryTaskRepository();
    audit = new StubAudit();
    ids = new SequentialIdGenerator();
  });

  describe('creating', () => {
    it('owns the task to the workspace subject, never to the request', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(scope)).unwrap();

      expect(task.ownerId).toBe(EMPLOYEE);
      expect(task.status).toBe('TODO');
      expect(task.priority).toBe('MEDIUM');
    });

    it('owns it to the SUBJECT when HR acts with elevated access', async () => {
      // HR creating a task while viewing an employee's workspace creates it in
      // THAT workspace — not in HR's own.
      const scope = await scopeFor(HR, 'HR', EMPLOYEE);
      const task = (await create(scope)).unwrap();

      expect(task.ownerId).toBe(EMPLOYEE);
      expect(scope.actorUserId).toBe(HR);
      expect(audit.elevated).toHaveLength(1);
    });

    it('rejects a blank title', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const result = await new CreateTaskUseCase(repository, clock, ids).execute(scope, {
        title: '   ',
      });

      expect(result.isErr()).toBe(true);
      expect(result.unwrapErr().code).toBe('tasks.title_required');
    });

    it('records a TaskCreated event stamped with the injected clock', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = Task.create({
        id: TaskId('11111111-1111-4111-8111-111111111111'),
        ownerId: scope.subjectUserId,
        title: 'Ship it',
        now: clock.now(),
      }).unwrap();

      const events = task.pullEvents();
      expect(events).toHaveLength(1);
      expect(events[0]?.eventName).toBe('tasks.created');
      // Not wall clock — otherwise the event and the row it describes disagree.
      expect(events[0]?.occurredAt).toEqual(clock.now());
      // Drained, so a second save cannot publish the same event twice.
      expect(task.pullEvents()).toEqual([]);
    });
  });

  describe('cross-workspace isolation', () => {
    /**
     * The heart of Phase 3. Every one of these would be a silent data leak
     * rather than a crash, which is why they are asserted individually rather
     * than trusted to the repository.
     */
    it('cannot read a colleague\'s task', async () => {
      const mine = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(mine)).unwrap();

      const theirs = await scopeFor(COLLEAGUE, 'EMPLOYEE', COLLEAGUE);
      const result = await new GetTaskUseCase(repository).execute(theirs, task.id);

      expect(result.isErr()).toBe(true);
      // NOT_FOUND, not FORBIDDEN — a 403 would confirm the id exists.
      expect(result.unwrapErr().kind).toBe('NOT_FOUND');
    });

    it('cannot update a colleague\'s task', async () => {
      const mine = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(mine)).unwrap();

      const theirs = await scopeFor(COLLEAGUE, 'EMPLOYEE', COLLEAGUE);
      const result = await new UpdateTaskUseCase(repository, clock).execute(theirs, task.id, {
        title: 'Hijacked',
      });

      expect(result.isErr()).toBe(true);
      expect(repository.rows.get(task.id)?.title).toBe('Write the handover note');
    });

    it('cannot change the status of a colleague\'s task', async () => {
      const mine = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(mine)).unwrap();

      const theirs = await scopeFor(COLLEAGUE, 'EMPLOYEE', COLLEAGUE);
      const result = await new ChangeTaskStatusUseCase(repository, clock).execute(
        theirs,
        task.id,
        'DONE',
      );

      expect(result.isErr()).toBe(true);
      expect(repository.rows.get(task.id)?.status).toBe('TODO');
    });

    it('cannot delete a colleague\'s task', async () => {
      const mine = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(mine)).unwrap();

      const theirs = await scopeFor(COLLEAGUE, 'EMPLOYEE', COLLEAGUE);
      const result = await new DeleteTaskUseCase(repository).execute(theirs, task.id);

      expect(result.isErr()).toBe(true);
      expect(repository.rows.has(task.id)).toBe(true);
    });

    it('does not leak a colleague\'s tasks into a listing', async () => {
      const mine = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const theirs = await scopeFor(COLLEAGUE, 'EMPLOYEE', COLLEAGUE);

      await create(mine, 'Mine');
      await create(theirs, 'Theirs');

      const page = await repository.search(mine, { limit: 50, offset: 0 });
      expect(page.items.map((task) => task.title)).toEqual(['Mine']);
      expect(page.total).toBe(1);
    });
  });

  describe('status transitions', () => {
    it('stamps completedAt on DONE and clears it on reopen', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(scope)).unwrap();
      const useCase = new ChangeTaskStatusUseCase(repository, clock);

      const done = (await useCase.execute(scope, task.id, 'DONE')).unwrap();
      expect(done.status).toBe('DONE');
      expect(done.completedAt).toEqual(clock.now());

      const reopened = (await useCase.execute(scope, task.id, 'IN_PROGRESS')).unwrap();
      // A reopened task carrying a completion time is the kind of inconsistency
      // that quietly corrupts every report built on it.
      expect(reopened.completedAt).toBeNull();
    });

    it('refuses an illegal transition', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(scope)).unwrap();
      const useCase = new ChangeTaskStatusUseCase(repository, clock);

      await useCase.execute(scope, task.id, 'CANCELLED');
      const result = await useCase.execute(scope, task.id, 'DONE');

      expect(result.isErr()).toBe(true);
      expect(result.unwrapErr().code).toBe('tasks.invalid_transition');
    });

    it('refuses a no-op transition', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = (await create(scope)).unwrap();

      const result = await new ChangeTaskStatusUseCase(repository, clock).execute(
        scope,
        task.id,
        'TODO',
      );

      expect(result.unwrapErr().code).toBe('tasks.status_unchanged');
    });

    it('records TaskCompleted exactly once', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = Task.create({
        id: TaskId('22222222-2222-4222-8222-222222222222'),
        ownerId: scope.subjectUserId,
        title: 'Ship it',
        now: clock.now(),
      }).unwrap();
      task.pullEvents();

      task.transitionTo('DONE', clock.now());
      const events = task.pullEvents();

      expect(events.map((event) => event.eventName)).toEqual(['tasks.completed']);
    });
  });

  describe('overdue', () => {
    it('counts an open task past its due date, and never a finished one', async () => {
      const scope = await scopeFor(EMPLOYEE, 'EMPLOYEE', EMPLOYEE);
      const task = Task.create({
        id: TaskId('33333333-3333-4333-8333-333333333333'),
        ownerId: scope.subjectUserId,
        title: 'Overdue thing',
        dueAt: new Date('2026-02-01T00:00:00.000Z'),
        now: clock.now(),
      }).unwrap();

      expect(task.isOverdue(clock.now())).toBe(true);

      task.transitionTo('DONE', clock.now());
      // Finishing late is still finishing; it must not keep flagging as overdue.
      expect(task.isOverdue(clock.now())).toBe(false);
    });
  });
});
