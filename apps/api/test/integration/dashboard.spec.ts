import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TaskPrioritiser } from '../../src/modules/dashboard/application/dashboard.ports';
import type { ProjectedTask, Recommendation } from '../../src/modules/dashboard/domain/dashboard';
import { DashboardProjectionWorker } from '../../src/modules/dashboard/infrastructure/dashboard-projection.worker';
import { OutboxRelay } from '../../src/modules/outbox/outbox-relay.service';
import { JobQueues, QUEUE_NAMES } from '../../src/shared/jobs/jobs.module';
import { TestHarness } from './harness';

/**
 * Phase 9 — the dashboard read model and recommendations.
 *
 * The prioritiser is a double (the real one calls a paid model); the read
 * model, the projection worker and the outbox routing are real.
 */

const ADMIN_EMAIL = 'dash-admin@synapseos.test';
const ADMIN_PASSWORD = 'dash-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

interface Session {
  accessToken: string;
  userId: string;
}

class CountingPrioritiser extends TaskPrioritiser {
  available = true;
  calls = 0;

  get isAvailable(): boolean {
    return this.available;
  }

  async prioritise(tasks: readonly ProjectedTask[]): Promise<readonly Recommendation[]> {
    this.calls += 1;
    return tasks.slice(0, 2).map((task) => ({ taskId: task.id, title: task.title, reason: `Because ${task.title}` }));
  }
}

describe('Phase 9 — dashboard', () => {
  const prioritiser = new CountingPrioritiser();
  let harness: TestHarness;
  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;

  beforeAll(async () => {
    harness = await TestHarness.start([], [{ provide: TaskPrioritiser, useValue: prioritiser }]);
  });

  afterAll(async () => {
    await harness?.stop();
  });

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
    expect(changed.status).toBe(200);
    return { accessToken: changed.body.accessToken, userId: changed.body.user.id };
  };

  const as = (session: Session) => ({
    get: (url: string) => harness.http.get(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`),
    post: (url: string, body?: object) =>
      harness.http.post(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`).send(body),
  });

  /** What the projection worker does for an event about this user. */
  const project = (ownerId: string, enqueuedAt = Date.now()) =>
    harness.app.get(DashboardProjectionWorker).handle({ data: { payload: { ownerId } }, timestamp: enqueuedAt });

  beforeEach(async () => {
    prioritiser.available = true;
    prioritiser.calls = 0;
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Dash Admin',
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
    hr = await onboard(admin, { email: 'dash-hr@synapseos.test', displayName: 'Hema Rao', role: 'HR' });
    employee = await onboard(hr, { email: 'dash-employee@synapseos.test', displayName: 'Priya', role: 'EMPLOYEE' });
    colleague = await onboard(hr, { email: 'dash-colleague@synapseos.test', displayName: 'Sam', role: 'EMPLOYEE' });
  });

  const seed = async (ownerId: string) => {
    const now = Date.now();
    await harness.prisma.task.createMany({
      data: [
        { ownerId, title: 'Renew the SSL certificate', priority: 'URGENT', dueAt: new Date(now - DAY) },
        { ownerId, title: 'Draft the rollback runbook', priority: 'HIGH', dueAt: new Date(now + 3 * DAY), status: 'IN_PROGRESS' },
        { ownerId, title: 'Book the offsite', priority: 'LOW', dueAt: new Date(now + 20 * DAY) },
        { ownerId, title: 'Tidy the wiki', priority: 'LOW' },
        { ownerId, title: 'Send the quarterly report', status: 'DONE', completedAt: new Date(now - 2 * DAY) },
      ],
    });
    const meeting = await harness.prisma.meeting.create({
      data: {
        ownerId,
        title: 'Weekly billing sync',
        filename: 'sync.mp3',
        mimeType: 'audio/mpeg',
        sizeBytes: 1_000,
        storageKey: `meetings/${ownerId}/sync`,
        status: 'READY',
        recordedAt: new Date(now - DAY),
        actionItems: {
          create: [
            { ownerId, position: 0, description: 'Confirm the window' },
            { ownerId, position: 1, description: 'Update the template', status: 'DISCARDED' },
          ],
        },
      },
    });
    await harness.prisma.meeting.create({
      data: {
        ownerId,
        title: 'Planning',
        filename: 'plan.mp3',
        mimeType: 'audio/mpeg',
        sizeBytes: 1_000,
        storageKey: `meetings/${ownerId}/plan`,
        status: 'TRANSCRIBING',
      },
    });
    await harness.prisma.document.createMany({
      data: [
        { ownerId, filename: 'handover.md', mimeType: 'text/markdown', sizeBytes: 10, storageKey: `documents/${ownerId}/a`, status: 'READY' },
        { ownerId, filename: 'scan.pdf', mimeType: 'application/pdf', sizeBytes: 10, storageKey: `documents/${ownerId}/b`, status: 'FAILED_EXTRACTION' },
        { ownerId, filename: 'draft.docx', mimeType: 'application/msword', sizeBytes: 10, storageKey: `documents/${ownerId}/c`, status: 'AWAITING_UPLOAD' },
      ],
    });
    return { meetingId: meeting.id };
  };

  it('builds the read model on first visit and shows the whole workspace', async () => {
    const { meetingId } = await seed(employee.userId);

    const response = await as(employee).get('/dashboard');
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.tasks).toEqual({
      open: 4,
      inProgress: 1,
      overdue: 1,
      dueToday: 0,
      dueThisWeek: 1,
      completedThisWeek: 1,
    });
    // Overdue first, then soonest due; undated last.
    expect(response.body.upcomingTasks.map((task: { title: string; overdue: boolean }) => [task.title, task.overdue])).toEqual([
      ['Renew the SSL certificate', true],
      ['Draft the rollback runbook', false],
      ['Book the offsite', false],
      ['Tidy the wiki', false],
    ]);
    expect(response.body.recentMeetings).toEqual([
      expect.objectContaining({ id: meetingId, title: 'Weekly billing sync', undecidedActionItems: 1 }),
      expect.objectContaining({ title: 'Planning', status: 'TRANSCRIBING' }),
    ]);
    // A reservation with nothing uploaded yet is not a document.
    expect(response.body.recentDocuments.map((document: { filename: string }) => document.filename).sort()).toEqual([
      'handover.md',
      'scan.pdf',
    ]);
    expect(response.body).toMatchObject({
      undecidedActionItems: 1,
      processing: { documents: 0, meetings: 1 },
      failed: { documents: 1, meetings: 0 },
    });
    expect(await harness.prisma.dashboardSnapshot.count()).toBe(1);
  });

  it('stays current through events, and collapses a burst into one rebuild', async () => {
    expect((await as(employee).get('/dashboard')).body.tasks.open).toBe(0);

    // A task created through the normal API records `tasks.created`...
    await as(employee).post('/tasks', { title: 'Write the postmortem', priority: 'HIGH' }).expect(201);
    expect((await as(employee).get('/dashboard')).body.tasks.open).toBe(0); // not yet projected

    // ...which the relay routes to BOTH the search index and the dashboard.
    await harness.app.get(OutboxRelay).drain();
    const queues = harness.app.get(JobQueues);
    expect(await queues.depth(QUEUE_NAMES.DASHBOARD_PROJECTION)).toMatchObject({ waiting: 1 });
    expect(await queues.depth(QUEUE_NAMES.SEARCH_INDEXING)).toMatchObject({ waiting: 1 });

    await project(employee.userId);
    const after = await as(employee).get('/dashboard');
    expect(after.body.tasks.open).toBe(1);
    expect(after.body.upcomingTasks[0].title).toBe('Write the postmortem');

    // An event enqueued BEFORE the last rebuild is already reflected: skipped.
    const refreshedAt = (await harness.prisma.dashboardSnapshot.findUniqueOrThrow({ where: { ownerId: employee.userId } }))
      .refreshedAt;
    await project(employee.userId, refreshedAt.getTime() - 1_000);
    const unchanged = await harness.prisma.dashboardSnapshot.findUniqueOrThrow({ where: { ownerId: employee.userId } });
    expect(unchanged.refreshedAt).toEqual(refreshedAt);
  });

  it('works out overdue at read time, so it is right after midnight with no event', async () => {
    await harness.prisma.task.create({
      data: { ownerId: employee.userId, title: 'Due in two hours', dueAt: new Date(Date.now() + 2 * HOUR) },
    });
    await project(employee.userId);
    // Age the stored due date as if time had passed since the projection ran.
    const snapshot = await harness.prisma.dashboardSnapshot.findUniqueOrThrow({ where: { ownerId: employee.userId } });
    const data = snapshot.data as { openTasks: Array<{ dueAt: string }> };
    data.openTasks[0]!.dueAt = new Date(Date.now() - HOUR).toISOString();
    await harness.prisma.dashboardSnapshot.update({ where: { ownerId: employee.userId }, data: { data } });

    const response = await as(employee).get('/dashboard');
    expect(response.body.tasks.overdue).toBe(1);
    expect(response.body.upcomingTasks[0].overdue).toBe(true);
  });

  describe('recommendations', () => {
    it('computes once per task set, serves from cache, and recomputes after a change', async () => {
      await seed(employee.userId);

      const first = await as(employee).get('/dashboard/recommendations');
      expect(first.body).toMatchObject({ status: 'ready', cached: false });
      expect(first.body.items).toHaveLength(2);
      expect(first.body.items[0]).toMatchObject({ title: 'Renew the SSL certificate', reason: expect.any(String) });

      // Page views do not recompute.
      for (let view = 0; view < 3; view += 1) {
        expect((await as(employee).get('/dashboard/recommendations')).body.cached).toBe(true);
      }
      expect(prioritiser.calls).toBe(1);

      // A change to the task set does — on the next look, once.
      await as(employee).post('/tasks', { title: 'Brand new urgent thing', priority: 'URGENT' }).expect(201);
      await project(employee.userId);
      expect((await as(employee).get('/dashboard/recommendations')).body.cached).toBe(false);
      expect((await as(employee).get('/dashboard/recommendations')).body.cached).toBe(true);
      expect(prioritiser.calls).toBe(2);
    });

    it('says empty with no open tasks, and unavailable without a model — never an error', async () => {
      expect((await as(employee).get('/dashboard/recommendations')).body).toMatchObject({ status: 'empty', items: [] });
      await seed(employee.userId);
      prioritiser.available = false;
      expect((await as(employee).get('/dashboard/recommendations')).body).toMatchObject({ status: 'unavailable', items: [] });
      // The dashboard itself does not depend on the model at all.
      expect((await as(employee).get('/dashboard')).status).toBe(200);
    });
  });

  describe('isolation', () => {
    it("never shows a colleague's workspace", async () => {
      await seed(employee.userId);
      const response = await as(colleague).get('/dashboard');
      expect(response.body.tasks.open).toBe(0);
      expect(response.body.recentMeetings).toEqual([]);
      expect(response.body.recentDocuments).toEqual([]);
    });

    it('lets HR see an employee dashboard with audited elevated access, and refuses an ADMIN', async () => {
      await seed(employee.userId);
      const elevated = await as(hr).get(`/dashboard?subjectUserId=${employee.userId}&justification=Review`);
      expect(elevated.status).toBe(200);
      expect(elevated.body.tasks.open).toBe(4);
      expect(await harness.prisma.auditEntry.count({ where: { action: 'WORKSPACE_ELEVATED_ACCESS' } })).toBe(1);

      expect((await as(admin).get(`/dashboard?subjectUserId=${employee.userId}`)).status).toBe(404);
    });
  });

  it('renders under 300 ms at p95 with a realistic workspace (Phase 9 exit criterion)', async () => {
    const ownerId = employee.userId;
    const now = Date.now();
    await harness.prisma.task.createMany({
      data: Array.from({ length: 2_000 }, (_, index) => ({
        ownerId,
        title: `Task ${index}`,
        priority: (['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const)[index % 4],
        status: index % 3 === 0 ? ('DONE' as const) : ('TODO' as const),
        completedAt: index % 3 === 0 ? new Date(now - (index % 20) * DAY) : null,
        dueAt: index % 5 === 0 ? null : new Date(now + ((index % 60) - 20) * DAY),
      })),
    });
    await harness.prisma.document.createMany({
      data: Array.from({ length: 300 }, (_, index) => ({
        ownerId,
        filename: `doc-${index}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes: 1_000,
        storageKey: `documents/${ownerId}/perf-${index}`,
        status: 'READY' as const,
      })),
    });
    for (let index = 0; index < 100; index += 1) {
      await harness.prisma.meeting.create({
        data: {
          ownerId,
          title: `Meeting ${index}`,
          filename: 'm.mp3',
          mimeType: 'audio/mpeg',
          sizeBytes: 1_000,
          storageKey: `meetings/${ownerId}/perf-${index}`,
          status: 'READY',
          actionItems: { create: [{ ownerId, position: 0, description: 'Follow up' }] },
        },
      });
    }
    await project(ownerId);

    const timings: number[] = [];
    for (let request = 0; request < 50; request += 1) {
      const started = performance.now();
      const response = await as(employee).get('/dashboard');
      timings.push(performance.now() - started);
      expect(response.status).toBe(200);
    }
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.ceil(timings.length * 0.95) - 1]!;
    console.log(`GET /dashboard over 50 requests: p50 ${timings[24]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms`);
    expect(p95).toBeLessThan(300);
  });
});
