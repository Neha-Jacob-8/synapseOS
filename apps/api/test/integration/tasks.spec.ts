import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TestHarness, readRefreshCookie } from './harness';

/**
 * Phase 3 exit criteria.
 *
 * "Repository integration-tested against real Postgres; an employee provably
 * cannot read or mutate another employee's task."
 *
 * The isolation cases run through the FULL stack — real guards, real
 * `WorkspaceScope`, real SQL. The unit suite proves the use cases respect a
 * scope; only this proves the scope actually becomes a WHERE clause.
 */

const ADMIN_EMAIL = 'tasks-admin@synapseos.test';
const ADMIN_PASSWORD = 'tasks-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';

interface Session {
  accessToken: string;
  userId: string;
}

describe('Phase 3 — Tasks', () => {
  let harness: TestHarness;

  beforeAll(async () => {
    harness = await TestHarness.start();
  });

  afterAll(async () => {
    await harness?.stop();
  });

  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;

  const login = async (email: string, password: string): Promise<Session> => {
    const response = await harness.http.post(`${API}/auth/login`).send({ email, password });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return { accessToken: response.body.accessToken, userId: response.body.user.id };
  };

  const onboard = async (
    creator: Session,
    account: { email: string; displayName: string; role: 'HR' | 'EMPLOYEE' },
  ): Promise<Session> => {
    const created = await harness.http
      .post(`${API}/accounts`)
      .set('Authorization', `Bearer ${creator.accessToken}`)
      .send(account);
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const first = await login(account.email, created.body.temporaryPassword);
    const changed = await harness.http
      .post(`${API}/auth/password`)
      .set('Authorization', `Bearer ${first.accessToken}`)
      .send({ currentPassword: created.body.temporaryPassword, newPassword: STRONG_PASSWORD });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);

    readRefreshCookie(changed.headers as Record<string, unknown>);
    return { accessToken: changed.body.accessToken, userId: changed.body.user.id };
  };

  const createTask = (session: Session, body: Record<string, unknown>, subjectUserId?: string) =>
    harness.http
      .post(`${API}/tasks${subjectUserId === undefined ? '' : `?subjectUserId=${subjectUserId}`}`)
      .set('Authorization', `Bearer ${session.accessToken}`)
      .send(body);

  const listTasks = (session: Session, query = '') =>
    harness.http
      .get(`${API}/tasks${query}`)
      .set('Authorization', `Bearer ${session.accessToken}`);

  beforeEach(async () => {
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Tasks Admin',
        role: 'ADMIN',
        status: 'ACTIVE',
        passwordCredential: {
          create: {
            hash: await hash(ADMIN_PASSWORD, {
              algorithm: Algorithm.Argon2id,
              memoryCost: 19_456,
              timeCost: 2,
              parallelism: 1,
            }),
            mustChangePassword: false,
          },
        },
      },
    });

    admin = await login(ADMIN_EMAIL, ADMIN_PASSWORD);
    hr = await onboard(admin, {
      email: 'tasks-hr@synapseos.test',
      displayName: 'Hema Rao',
      role: 'HR',
    });
    employee = await onboard(hr, {
      email: 'tasks-employee@synapseos.test',
      displayName: 'Priya Raman',
      role: 'EMPLOYEE',
    });
    colleague = await onboard(hr, {
      email: 'tasks-colleague@synapseos.test',
      displayName: 'Sam Okafor',
      role: 'EMPLOYEE',
    });
  });

  describe('owning your own work', () => {
    it('creates, reads, updates and deletes', async () => {
      const created = await createTask(employee, {
        title: 'Draft the Q3 handover',
        description: 'Cover the migration runbook',
        priority: 'HIGH',
        dueAt: '2026-09-01T12:00:00.000Z',
      });

      expect(created.status).toBe(201);
      expect(created.body.ownerId).toBe(employee.userId);
      expect(created.body.status).toBe('TODO');

      const id = created.body.id;

      const fetched = await harness.http
        .get(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`);
      expect(fetched.status).toBe(200);
      expect(fetched.body.title).toBe('Draft the Q3 handover');

      const updated = await harness.http
        .patch(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ title: 'Draft the Q3 handover note', priority: 'URGENT' });
      expect(updated.status).toBe(200);
      expect(updated.body.title).toBe('Draft the Q3 handover note');
      expect(updated.body.priority).toBe('URGENT');

      const removed = await harness.http
        .delete(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`);
      expect(removed.status).toBe(204);

      const gone = await harness.http
        .get(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`);
      expect(gone.status).toBe(404);
    });

    it('clears the due date when sent null, and leaves it alone when omitted', async () => {
      const created = await createTask(employee, {
        title: 'Dated',
        dueAt: '2026-09-01T12:00:00.000Z',
      });
      const id = created.body.id;

      const untouched = await harness.http
        .patch(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ title: 'Still dated' });
      expect(untouched.body.dueAt).toBe('2026-09-01T12:00:00.000Z');

      const cleared = await harness.http
        .patch(`${API}/tasks/${id}`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ dueAt: null });
      expect(cleared.body.dueAt).toBeNull();
    });

    it('walks the status machine and refuses illegal moves', async () => {
      const created = await createTask(employee, { title: 'Ship it' });
      const id = created.body.id;

      const setStatus = (status: string) =>
        harness.http
          .post(`${API}/tasks/${id}/status`)
          .set('Authorization', `Bearer ${employee.accessToken}`)
          .send({ status });

      const done = await setStatus('DONE');
      expect(done.status).toBe(200);
      expect(done.body.completedAt).not.toBeNull();
      expect(done.body.isOverdue).toBe(false);

      const again = await setStatus('DONE');
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('tasks.status_unchanged');

      const reopened = await setStatus('IN_PROGRESS');
      expect(reopened.body.completedAt).toBeNull();

      await setStatus('CANCELLED');
      const illegal = await setStatus('DONE');
      expect(illegal.status).toBe(409);
      expect(illegal.body.code).toBe('tasks.invalid_transition');
    });

    it('writes domain events to the outbox in the same transaction', async () => {
      const created = await createTask(employee, { title: 'Emits events' });
      await harness.http
        .post(`${API}/tasks/${created.body.id}/status`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ status: 'DONE' });

      const events = await harness.prisma.outboxEvent.findMany({
        where: { aggregateId: created.body.id },
        orderBy: { occurredAt: 'asc' },
      });

      expect(events.map((event) => event.eventName)).toEqual(['tasks.created', 'tasks.completed']);
      expect(events[0]?.aggregateType).toBe('Task');
      // Correlated back to the originating request, so a Phase 4 worker failure
      // can be traced to the call that produced the job.
      expect(events[0]?.correlationId).toBeTypeOf('string');
    });

    it('rejects a task with no title', async () => {
      const response = await createTask(employee, { title: '   ' });
      expect(response.status).toBe(400);
    });
  });

  describe('cross-workspace isolation', () => {
    let taskId: string;

    beforeEach(async () => {
      const created = await createTask(employee, { title: "Priya's private task" });
      taskId = created.body.id;
    });

    it('hides a colleague\'s task from every read and write path', async () => {
      const auth = { Authorization: `Bearer ${colleague.accessToken}` };

      const read = await harness.http.get(`${API}/tasks/${taskId}`).set(auth);
      expect(read.status).toBe(404);

      const update = await harness.http
        .patch(`${API}/tasks/${taskId}`)
        .set(auth)
        .send({ title: 'Hijacked' });
      expect(update.status).toBe(404);

      const status = await harness.http
        .post(`${API}/tasks/${taskId}/status`)
        .set(auth)
        .send({ status: 'CANCELLED' });
      expect(status.status).toBe(404);

      const removed = await harness.http.delete(`${API}/tasks/${taskId}`).set(auth);
      expect(removed.status).toBe(404);

      // ...and nothing actually changed.
      const stillThere = await harness.prisma.task.findUnique({ where: { id: taskId } });
      expect(stillThere?.title).toBe("Priya's private task");
      expect(stillThere?.status).toBe('TODO');
    });

    it('keeps listings scoped to one workspace', async () => {
      await createTask(colleague, { title: "Sam's task" });

      const mine = await listTasks(employee);
      expect(mine.body.items.map((task: { title: string }) => task.title)).toEqual([
        "Priya's private task",
      ]);
      expect(mine.body.total).toBe(1);

      const theirs = await listTasks(colleague);
      expect(theirs.body.items.map((task: { title: string }) => task.title)).toEqual([
        "Sam's task",
      ]);
    });

    it('refuses an employee who names a colleague as the subject', async () => {
      // The scope guard rejects before any task query runs — this is the
      // request an injected prompt would try to make.
      const response = await listTasks(employee, `?subjectUserId=${colleague.userId}`);
      expect(response.status).toBe(404);
    });

    it('refuses an ADMIN reading an employee workspace', async () => {
      const response = await listTasks(admin, `?subjectUserId=${employee.userId}`);

      // The headline property: Admin holds every administrative capability and
      // none of the workspace-access one.
      expect(response.status).toBe(404);
      expect(
        await harness.prisma.auditEntry.count({ where: { action: 'WORKSPACE_ELEVATED_ACCESS' } }),
      ).toBe(0);
    });
  });

  describe('HR elevated access', () => {
    it('reads an employee\'s tasks and writes exactly one audit entry per read', async () => {
      await createTask(employee, { title: 'Visible to HR' });
      await harness.prisma.auditEntry.deleteMany();

      const response = await listTasks(
        hr,
        `?subjectUserId=${employee.userId}&justification=Reviewing%20Q3%20handover`,
      );

      expect(response.status).toBe(200);
      expect(response.body.items.map((task: { title: string }) => task.title)).toEqual([
        'Visible to HR',
      ]);

      const entries = await harness.prisma.auditEntry.findMany({
        where: { action: 'WORKSPACE_ELEVATED_ACCESS' },
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        actorUserId: hr.userId,
        subjectUserId: employee.userId,
        justification: 'Reviewing Q3 handover',
      });
    });

    it('creates into the SUBJECT\'s workspace, not HR\'s own', async () => {
      const created = await createTask(hr, { title: 'Filed on their behalf' }, employee.userId);

      expect(created.status).toBe(201);
      expect(created.body.ownerId).toBe(employee.userId);

      // And it really is in the employee's list, not HR's.
      const hrOwn = await listTasks(hr);
      expect(hrOwn.body.total).toBe(0);

      const theirs = await listTasks(employee);
      expect(theirs.body.items.map((task: { title: string }) => task.title)).toEqual([
        'Filed on their behalf',
      ]);
    });
  });

  describe('filtering, sorting and pagination', () => {
    beforeEach(async () => {
      await createTask(employee, { title: 'Alpha', priority: 'LOW' });
      await createTask(employee, {
        title: 'Bravo',
        priority: 'URGENT',
        dueAt: '2020-01-01T00:00:00.000Z',
      });
      await createTask(employee, { title: 'Charlie', priority: 'MEDIUM' });
    });

    it('filters by status', async () => {
      const all = await listTasks(employee);
      const target = all.body.items.find((task: { title: string }) => task.title === 'Alpha');

      await harness.http
        .post(`${API}/tasks/${target.id}/status`)
        .set('Authorization', `Bearer ${employee.accessToken}`)
        .send({ status: 'DONE' });

      const open = await listTasks(employee, '?status=TODO');
      expect(open.body.items.map((task: { title: string }) => task.title).sort()).toEqual([
        'Bravo',
        'Charlie',
      ]);
    });

    it('finds overdue open tasks only', async () => {
      const response = await listTasks(employee, '?overdueOnly=true');
      expect(response.body.items.map((task: { title: string }) => task.title)).toEqual(['Bravo']);
      expect(response.body.items[0].isOverdue).toBe(true);
    });

    it('sorts by priority most-urgent-first, not alphabetically', async () => {
      const response = await listTasks(employee, '?sortBy=priority&direction=asc');
      // Alphabetical order on the enum would give HIGH, LOW, MEDIUM, URGENT —
      // which is why priority sorting is special-cased in the repository.
      expect(response.body.items.map((task: { title: string }) => task.title)).toEqual([
        'Bravo',
        'Charlie',
        'Alpha',
      ]);
    });

    it('matches keywords case-insensitively across title and description', async () => {
      const response = await listTasks(employee, '?search=bra');
      expect(response.body.items.map((task: { title: string }) => task.title)).toEqual(['Bravo']);
    });

    it('paginates with a total that ignores the page window', async () => {
      const response = await listTasks(employee, '?limit=2&offset=0');
      expect(response.body.items).toHaveLength(2);
      expect(response.body.total).toBe(3);
      expect(response.body.limit).toBe(2);
    });

    it('caps the page size', async () => {
      const response = await listTasks(employee, '?limit=5000');
      expect(response.status).toBe(400);
    });

    it('summarises counts by status in one call', async () => {
      const response = await harness.http
        .get(`${API}/tasks/summary`)
        .set('Authorization', `Bearer ${employee.accessToken}`);

      expect(response.status).toBe(200);
      // Every status present, so a client never distinguishes "none" from
      // "absent".
      expect(response.body).toEqual({ TODO: 3, IN_PROGRESS: 0, DONE: 0, CANCELLED: 0 });
    });
  });

  it('requires authentication', async () => {
    const response = await harness.http.get(`${API}/tasks`);
    expect(response.status).toBe(401);
  });
});
