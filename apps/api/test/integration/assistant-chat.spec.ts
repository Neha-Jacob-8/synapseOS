import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WorkspaceScope } from '../../src/shared/kernel';
import { AgentCatalog } from '../../src/modules/assistant/application/agents/agent-catalog';
import { MEETING_AGENT_PROMPT } from '../../src/modules/assistant/application/agents/meeting-agent';
import { TASK_AGENT_PROMPT } from '../../src/modules/assistant/application/agents/task-agent';
import { ORCHESTRATOR_PROMPT } from '../../src/modules/assistant/application/orchestrator/orchestrator';
import { AssistantSettings } from '../../src/modules/assistant/application/ports/assistant.repository';
import { ChatModel, ChatModelError } from '../../src/modules/assistant/application/ports/chat-model.port';
import {
  ScriptedChatModel,
  answer,
  callTools,
  queryOf,
  stepOf,
  systemPromptOf,
  toolResults,
  type ScriptedTurn,
} from '../../src/modules/assistant/application/testing/scripted-chat-model';
import { TestHarness } from './harness';

/**
 * Phase 8 — the chatbot, end to end through HTTP, with a scripted model.
 *
 * The orchestrator and the sub-agents share one model, and sub-agents run
 * concurrently, so the script answers by WHO is asking (their system prompt)
 * and how far into their run they are — not by arrival order.
 */

const ADMIN_EMAIL = 'chat-admin@synapseos.test';
const ADMIN_PASSWORD = 'chat-admin-launch-code';
const STRONG_PASSWORD = 'correct-horse-battery-staple';
const API = '/api/v1';

interface Session {
  accessToken: string;
  userId: string;
}

const isOrchestrator = (turn: ScriptedTurn) => systemPromptOf(turn) === ORCHESTRATOR_PROMPT;
const isTaskAgent = (turn: ScriptedTurn) => systemPromptOf(turn) === TASK_AGENT_PROMPT;
const isMeetingAgent = (turn: ScriptedTurn) => systemPromptOf(turn) === MEETING_AGENT_PROMPT;

describe('Phase 8 — chatbot orchestrator', () => {
  const model = new ScriptedChatModel();
  const settings = { enabled: true, dailyTokenLimit: 1_000_000 };
  let harness: TestHarness;
  let admin: Session;
  let hr: Session;
  let employee: Session;
  let colleague: Session;
  let meetingId: string;

  beforeAll(async () => {
    harness = await TestHarness.start(
      [],
      [
        { provide: ChatModel, useValue: model },
        { provide: AssistantSettings, useValue: settings },
      ],
    );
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
    delete: (url: string) =>
      harness.http.delete(`${API}${url}`).set('Authorization', `Bearer ${session.accessToken}`),
  });

  const chat = (session: Session, message: string, conversationId?: string) =>
    as(session).post('/assistant/chat', { message, ...(conversationId === undefined ? {} : { conversationId }) });

  beforeEach(async () => {
    settings.enabled = true;
    settings.dailyTokenLimit = 1_000_000;
    await harness.reset();
    await harness.prisma.identity.create({
      data: {
        email: ADMIN_EMAIL,
        displayName: 'Chat Admin',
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
    hr = await onboard(admin, { email: 'chat-hr@synapseos.test', displayName: 'Hema Rao', role: 'HR' });
    employee = await onboard(hr, { email: 'chat-employee@synapseos.test', displayName: 'Priya', role: 'EMPLOYEE' });
    colleague = await onboard(hr, { email: 'chat-colleague@synapseos.test', displayName: 'Sam', role: 'EMPLOYEE' });

    await as(employee).post('/tasks', { title: 'Draft the rollback runbook', priority: 'HIGH' }).expect(201);
    const meeting = await harness.prisma.meeting.create({
      data: {
        ownerId: employee.userId,
        title: 'Weekly billing sync',
        filename: 'sync.mp3',
        mimeType: 'audio/mpeg',
        sizeBytes: 1_000,
        storageKey: `meetings/${employee.userId}/sync`,
        status: 'READY',
        summary: 'Agreed to freeze billing schema changes until the cutover.',
        keyPoints: ['Schema freeze'],
        transcribedAt: new Date(),
        summarisedAt: new Date(),
      },
    });
    meetingId = meeting.id;
  });

  /**
   * Sub-agents answer only after BOTH have started — so the multi-domain test
   * deadlocks (and fails on timeout) unless they really run concurrently.
   */
  const barrier = (parties: number) => {
    let arrived = 0;
    let release!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    return async (): Promise<void> => {
      arrived += 1;
      if (arrived === parties) release();
      await Promise.race([
        open,
        new Promise((_, reject) =>
          setTimeout(() => reject(new ChatModelError('sub-agents ran sequentially', 'unavailable')), 2_000),
        ),
      ]);
    };
  };

  describe('multi-domain query', () => {
    it('fans out to two specialists in parallel and returns one reply with citations', async () => {
      const bothStarted = barrier(2);
      model.respondWith(async (turn) => {
        if (isOrchestrator(turn)) {
          if (stepOf(turn) === 1) {
            return callTools(
              { name: 'ask_meeting_agent', args: { query: 'Summarise my most recent meeting.' } },
              { name: 'ask_task_agent', args: { query: 'List my open tasks.' } },
            );
          }
          // Both results come back in ONE step (§3.1).
          const results = toolResults(turn) as Array<{ ok: boolean; answer: string }>;
          expect(results.map((result) => result.ok)).toEqual([true, true]);
          return answer(`Meeting: ${results[0]!.answer} Tasks: ${results[1]!.answer}`);
        }
        if (stepOf(turn) === 1) {
          await bothStarted();
          return isMeetingAgent(turn)
            ? callTools({ name: 'list_recent_meetings', args: {} })
            : callTools({ name: 'list_tasks', args: {} });
        }
        return answer(isMeetingAgent(turn) ? 'The billing sync agreed a schema freeze.' : 'One open task: the rollback runbook.');
      });

      const response = await chat(employee, 'Summarise my last meeting and show related open tasks.');
      expect(response.status, JSON.stringify(response.body)).toBe(200);

      expect(response.body.reply).toMatchObject({
        role: 'ASSISTANT',
        content: 'Meeting: The billing sync agreed a schema freeze. Tasks: One open task: the rollback runbook.',
      });
      expect(response.body.reply.delegations).toEqual([
        expect.objectContaining({ agent: expect.any(String), ok: true }),
        expect.objectContaining({ agent: expect.any(String), ok: true }),
      ]);
      expect(response.body.reply.citations).toEqual(
        expect.arrayContaining([
          { type: 'MEETING', id: meetingId, title: 'Weekly billing sync' },
          expect.objectContaining({ type: 'TASK', title: 'Draft the rollback runbook' }),
        ]),
      );

      // Both messages stored; usage recorded per agent, with the delegation count.
      const detail = await as(employee).get(`/assistant/conversations/${response.body.conversationId}`);
      expect(detail.body.messages.map((message: { role: string }) => message.role)).toEqual(['USER', 'ASSISTANT']);
      const usage = await harness.prisma.assistantUsage.findMany({ orderBy: { agent: 'asc' } });
      expect(usage.map((row) => row.agent).sort()).toEqual(['meeting', 'orchestrator', 'task']);
      expect(usage.find((row) => row.agent === 'orchestrator')?.delegations).toBe(2);
    });

    it('passes every sub-agent the exact scope object the guard authorized', async () => {
      const catalog = harness.app.get(AgentCatalog);
      const original = catalog.build.bind(catalog);
      const scopes: WorkspaceScope[] = [];
      catalog.build = (name, scope) => {
        scopes.push(scope);
        return original(name, scope);
      };

      try {
        model.respondWith((turn) => {
          if (isOrchestrator(turn)) {
            return stepOf(turn) === 1
              ? callTools(
                  { name: 'ask_task_agent', args: { query: 'List my tasks.' } },
                  { name: 'ask_meeting_agent', args: { query: 'List my meetings.' } },
                  { name: 'ask_search_agent', args: { query: 'Find runbook.' } },
                )
              : answer('Done.');
          }
          return answer('Nothing to add.');
        });

        expect((await chat(employee, 'Everything about the runbook')).status).toBe(200);
      } finally {
        catalog.build = original;
      }

      expect(scopes).toHaveLength(3);
      // One object, by identity — never re-derived per delegation (§3.1).
      expect(new Set(scopes).size).toBe(1);
      expect(scopes[0]!.subjectUserId).toBe(employee.userId);
      expect(scopes[0]!.actorUserId).toBe(employee.userId);
    });
  });

  describe('write confirmation', () => {
    const proposeCreate = () =>
      model.respondWith((turn) => {
        if (isOrchestrator(turn)) {
          return stepOf(turn) === 1
            ? callTools({ name: 'ask_task_agent', args: { query: 'Create a task to book the offsite.' } })
            : answer('I have proposed the task; confirm it in the app.');
        }
        return stepOf(turn) === 1
          ? callTools({ name: 'create_task', args: { title: 'Book the offsite', priority: 'MEDIUM' } })
          : answer('Proposed "Book the offsite" — waiting for confirmation.');
      });

    it('proposes, changes nothing, and creates the task only on confirm', async () => {
      proposeCreate();
      const before = await harness.prisma.task.count();

      const response = await chat(employee, 'Create a task to book the offsite');
      expect(response.status).toBe(200);
      expect(response.body.pendingActions).toEqual([
        expect.objectContaining({ kind: 'create_task', status: 'PENDING', summary: 'Create task "Book the offsite"' }),
      ]);
      expect(await harness.prisma.task.count()).toBe(before);

      const actionId = response.body.pendingActions[0].id as string;
      const confirmed = await as(employee).post(`/assistant/pending-actions/${actionId}/confirm`);
      expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
      expect(confirmed.body).toMatchObject({ status: 'CONFIRMED', result: { taskId: expect.any(String) } });

      const task = await harness.prisma.task.findUniqueOrThrow({ where: { id: confirmed.body.result.taskId } });
      expect(task).toMatchObject({ title: 'Book the offsite', ownerId: employee.userId });

      // Never twice.
      const again = await as(employee).post(`/assistant/pending-actions/${actionId}/confirm`);
      expect(again.status).toBe(409);
      expect(await harness.prisma.task.count()).toBe(before + 1);
    });

    it('cancels without changing anything', async () => {
      proposeCreate();
      const response = await chat(employee, 'Create a task to book the offsite');
      const actionId = response.body.pendingActions[0].id as string;

      const cancelled = await as(employee).post(`/assistant/pending-actions/${actionId}/cancel`);
      expect(cancelled.body.status).toBe('CANCELLED');
      expect((await as(employee).post(`/assistant/pending-actions/${actionId}/confirm`)).status).toBe(409);
      expect(await harness.prisma.task.count({ where: { title: 'Book the offsite' } })).toBe(0);
    });

    it('lets no one else confirm, read or continue the conversation', async () => {
      proposeCreate();
      const response = await chat(employee, 'Create a task to book the offsite');
      const { conversationId } = response.body;
      const actionId = response.body.pendingActions[0].id as string;

      expect((await as(colleague).post(`/assistant/pending-actions/${actionId}/confirm`)).status).toBe(404);
      expect((await as(colleague).get(`/assistant/conversations/${conversationId}`)).status).toBe(404);
      expect((await chat(colleague, 'and?', conversationId)).status).toBe(404);
      expect((await as(colleague).get('/assistant/conversations')).body.items).toEqual([]);
      expect(await harness.prisma.task.count({ where: { title: 'Book the offsite' } })).toBe(0);
    });
  });

  it('keeps an HR elevated conversation bound to that subject, and away from the employee', async () => {
    model.respondWith((turn) =>
      isOrchestrator(turn) && stepOf(turn) === 1
        ? callTools({ name: 'ask_task_agent', args: { query: 'List the tasks.' } })
        : stepOf(turn) === 1 && isTaskAgent(turn)
          ? callTools({ name: 'list_tasks', args: {} })
          : answer('One task.'),
    );

    const query = `?subjectUserId=${employee.userId}&justification=Grievance%20review`;
    const response = await as(hr).post(`/assistant/chat${query}`, { message: 'What is this person working on?' });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    // The task specialist saw the employee's task — the chosen subject only.
    const taskTurn = model.turns.filter(isTaskAgent).at(-1)!;
    const [list] = toolResults(taskTurn) as Array<{ tasks: Array<{ title: string }> }>;
    expect(list!.tasks.map((task) => task.title)).toEqual(['Draft the rollback runbook']);
    expect(queryOf(model.turns.filter(isOrchestrator)[0]!)).toMatch(/HR reviewer/);

    const conversation = await harness.prisma.assistantConversation.findFirstOrThrow();
    expect(conversation).toMatchObject({ actorId: hr.userId, subjectUserId: employee.userId });
    expect((await as(employee).get('/assistant/conversations')).body.items).toEqual([]);
    expect(await harness.prisma.auditEntry.count({ where: { action: 'WORKSPACE_ELEVATED_ACCESS' } })).toBeGreaterThan(0);
  });

  it('answers partially when a specialist fails, and says what it could not reach', async () => {
    model.respondWith((turn) => {
      if (isOrchestrator(turn)) {
        if (stepOf(turn) === 1) {
          return callTools(
            { name: 'ask_meeting_agent', args: { query: 'Summarise my last meeting.' } },
            { name: 'ask_task_agent', args: { query: 'List my open tasks.' } },
          );
        }
        const [meeting, task] = toolResults(turn) as Array<{ ok: boolean; answer: string }>;
        expect(meeting!.ok).toBe(false);
        expect(task!.ok).toBe(true);
        return answer(`I could not reach your meetings right now. ${task!.answer}`);
      }
      if (isMeetingAgent(turn)) throw new ChatModelError('the model service is unavailable', 'unavailable');
      return answer('One open task: the rollback runbook.');
    });

    const response = await chat(employee, 'Summarise my last meeting and show my open tasks');
    expect(response.status).toBe(200);
    expect(response.body.reply.content).toBe('I could not reach your meetings right now. One open task: the rollback runbook.');
    expect(
      response.body.reply.delegations.map((delegation: { agent: string; ok: boolean }) => [delegation.agent, delegation.ok]).sort(),
    ).toEqual([
      ['meeting', false],
      ['task', true],
    ]);
  });

  it('caps fan-out at 4 per step and delegations at 6 per message', async () => {
    model.respondWith((turn) => {
      if (isOrchestrator(turn)) {
        const step = stepOf(turn);
        if (step <= 2) {
          return callTools(
            ...['task', 'meeting', 'document', 'search', 'task'].map((agent) => ({
              name: `ask_${agent}_agent`,
              args: { query: `Question ${step} for ${agent}` },
            })),
          );
        }
        const results = toolResults(turn) as Array<{ ok?: boolean; answer?: string; error?: string }>;
        // Step 1: four ran, the fifth was refused by the per-step cap.
        expect(results[4]!.error).toMatch(/Only 4 tool calls/);
        // Step 2: two more ran (total 6); the rest hit the per-message cap.
        expect(results.slice(5, 7).every((result) => result.ok === true)).toBe(true);
        expect(results.slice(7, 9).every((result) => /Delegation limit/.test(result.answer ?? ''))).toBe(true);
        return answer('Here is what I found within the limits.');
      }
      return answer('ok');
    });

    const response = await chat(employee, 'Tell me absolutely everything');
    expect(response.status).toBe(200);
    expect(response.body.reply.delegations).toHaveLength(6);
  });

  it('carries conversation history to the orchestrator, but never to a specialist', async () => {
    model.respondWith((turn) =>
      isOrchestrator(turn) && stepOf(turn) === 1 && queryOf(turn).includes('those')
        ? callTools({ name: 'ask_task_agent', args: { query: 'Which of my HIGH priority tasks are overdue?' } })
        : answer(isOrchestrator(turn) ? 'Noted.' : 'None are overdue.'),
    );

    const first = await chat(employee, 'I care most about high-priority work.');
    await chat(employee, 'Are any of those overdue?', first.body.conversationId).expect(200);

    // The second message's first orchestrator step.
    const orchestratorTurn = model.turns.find((turn) => isOrchestrator(turn) && queryOf(turn).includes('those'))!;
    expect(orchestratorTurn.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user']);
    const specialistTurn = model.turns.find(isTaskAgent)!;
    expect(specialistTurn.messages.map((message) => message.role)).toEqual(['system', 'user']);
    expect(queryOf(specialistTurn)).toContain('Which of my HIGH priority tasks are overdue?');
  });

  it('streams progress as Server-Sent Events', async () => {
    model.respondWith((turn) =>
      isOrchestrator(turn) && stepOf(turn) === 1
        ? callTools({ name: 'ask_search_agent', args: { query: 'Find the runbook.' } })
        : answer('Found it.'),
    );

    const response = await harness.http
      .post(`${API}/assistant/chat/stream`)
      .set('Authorization', `Bearer ${employee.accessToken}`)
      .send({ message: 'Where is the runbook?' })
      .buffer(true)
      .parse((res, callback) => {
        let text = '';
        res.on('data', (chunk: Buffer) => (text += chunk.toString()));
        res.on('end', () => callback(null, text));
      });

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/event-stream/);
    const events = [...(response.body as string).matchAll(/^event: (\w+)$/gm)].map((match) => match[1]);
    expect(events).toEqual(['conversation', 'delegation_started', 'delegation_finished', 'reply']);
    expect(response.body).toContain('"agent":"search"');
    expect(response.body).toContain('Found it.');
  });

  describe('release gates', () => {
    it('with the assistant disabled, chat is absent and the standard workflows are untouched', async () => {
      settings.enabled = false;
      expect((await chat(employee, 'hello')).status).toBe(404);
      expect((await as(employee).get('/assistant/conversations')).status).toBe(404);

      expect((await as(employee).get('/tasks')).body.total).toBe(1);
      expect((await as(employee).post('/tasks', { title: 'Still works' })).status).toBe(201);
      expect((await as(employee).get(`/meetings/${meetingId}`)).status).toBe(200);
      expect((await as(employee).get('/search?q=runbook')).status).toBe(200);
    });

    it('stops at the daily token limit', async () => {
      model.respondWith(() => answer('Hello.'));
      expect((await chat(employee, 'hi')).status).toBe(200);

      settings.dailyTokenLimit = 1_000;
      await harness.prisma.assistantUsage.updateMany({ data: { promptTokens: 1_000 } });
      const limited = await chat(employee, 'hi again');
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe('assistant.daily_limit_reached');
    });
  });

  it('reports per-agent usage to an admin, and to no one else', async () => {
    model.respondWith((turn) =>
      isOrchestrator(turn) && stepOf(turn) === 1
        ? callTools({ name: 'ask_task_agent', args: { query: 'List tasks.' } })
        : answer('ok'),
    );
    await chat(employee, 'tasks?').expect(200);

    const usage = await as(admin).get('/assistant/usage?days=1');
    expect(usage.status, JSON.stringify(usage.body)).toBe(200);
    expect(usage.body).toMatchObject({ days: 1, turns: 1, averageDelegationsPerTurn: 1 });
    expect(usage.body.agents.map((row: { agent: string }) => row.agent)).toEqual(['orchestrator', 'task']);

    expect((await as(employee).get('/assistant/usage')).status).toBe(403);
  });

  it('requires authentication', async () => {
    expect((await harness.http.post(`${API}/assistant/chat`).send({ message: 'x' })).status).toBe(401);
  });
});
