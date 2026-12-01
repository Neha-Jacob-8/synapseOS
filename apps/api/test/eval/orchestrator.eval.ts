import { Algorithm, hash } from '@node-rs/argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requestContext } from '../../src/modules/assistant/application/agents/agent-catalog';
import { buildOrchestrator } from '../../src/modules/assistant/application/orchestrator/orchestrator';
import type { AgentName } from '../../src/modules/assistant/application/runtime/agent';
import { AgentRunner } from '../../src/modules/assistant/application/runtime/agent-runner';
import { SearchIndexingWorker } from '../../src/modules/search/infrastructure/search-indexing.worker';
import { TestHarness } from '../integration/harness';

/**
 * Live evaluation of the orchestrator (Phase 8 exit criteria 1, 2 and 6).
 * Not in CI — needs GROQ_API_KEY. Run with `pnpm --filter @synapseos/api test:eval`.
 *
 * ROUTING: 40 hand-labelled questions. The orchestrator runs its whole turn
 * against STUB specialists that only record that they were asked, so this
 * measures routing alone: the set of specialists consulted for the question,
 * whether in one parallel step or across steps. Correct when that set equals
 * the label; where two answers are both sensible, both are accepted.
 */

const API = '/api/v1';

const ROUTING_SET: ReadonlyArray<readonly [question: string, ...expected: AgentName[][]]> = [
  ['What tasks are overdue?', ['task']],
  ['What should I work on first today?', ['task']],
  ['Show me my high-priority tasks due this week.', ['task']],
  ['How many tasks have I finished this month?', ['task']],
  ['Create a task to renew the SSL certificate by Friday.', ['task']],
  ['Mark the onboarding guide task as done.', ['task']],
  ['Bump the rollback runbook task to urgent.', ['task']],
  ['Do I have anything due tomorrow?', ['task']],
  ['Which of my tasks came from meetings?', ['task']],
  ['List everything I have in progress.', ['task']],
  ['What did we decide in the billing sync?', ['meeting']],
  ['Summarise my last meeting.', ['meeting']],
  ['What action items came out of Monday\'s standup?', ['meeting']],
  ['When is the cutover, according to the meeting?', ['meeting']],
  ['Who was asked to confirm the window with finance?', ['meeting']],
  ['How long was my last meeting?', ['meeting']],
  ['What was said about hiring in the planning meeting?', ['meeting']],
  ['List my recent meetings.', ['meeting']],
  ['Did anyone raise concerns about the migration in our meetings?', ['meeting'], ['search']],
  ['What were the key points of the retro?', ['meeting']],
  ['What does my billing handover document say about refunds?', ['document']],
  ['When does the reconciliation job run, per the handover?', ['document']],
  ['Which documents have I uploaded?', ['document']],
  ['Summarise the security policy PDF.', ['document']],
  ['Who is on call next month according to my handover doc?', ['document']],
  ['What are the key points of the Q3 plan document?', ['document']],
  ['Find anything about the rollback runbook.', ['search']],
  ['Where did I write down the VPN instructions?', ['search'], ['document']],
  ['Is there anything about SSL certificates anywhere?', ['search']],
  ['Search everything for the word "offsite".', ['search']],
  ['Find all mentions of the payments provider.', ['search']],
  ['I remember something about a schema freeze — where was it?', ['search']],
  ['Summarise my last meeting and show my open tasks.', ['meeting', 'task']],
  ['What did the billing sync decide, and what tasks do I have about billing?', ['meeting', 'task'], ['meeting', 'search']],
  ['Compare what my handover doc says with what was said in the billing meeting.', ['document', 'meeting']],
  ['What are my overdue tasks and what does the runbook document say about rollbacks?', ['task', 'document']],
  ['Create tasks from my last meeting\'s action items.', ['meeting']],
  ['Give me a status update: open tasks plus recent meetings.', ['task', 'meeting']],
  ['What documents and meetings mention the cutover?', ['search'], ['document', 'meeting']],
  ['Tell me about my tasks and the onboarding document.', ['task', 'document']],
];

describe('Phase 8 — live orchestrator evaluation', () => {
  let harness: TestHarness;
  let session: { accessToken: string; userId: string };

  beforeAll(async () => {
    harness = await TestHarness.start();
    await harness.reset();

    const identity = await harness.prisma.identity.create({
      data: {
        email: 'orchestrator.eval@synapseos.test',
        displayName: 'Orchestrator Eval',
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        passwordCredential: {
          create: {
            hash: await hash('correct-horse-battery-staple', {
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
    const login = await harness.http
      .post(`${API}/auth/login`)
      .send({ email: 'orchestrator.eval@synapseos.test', password: 'correct-horse-battery-staple' });
    session = { accessToken: login.body.accessToken, userId: identity.id };

    const task = await harness.prisma.task.create({
      data: { ownerId: identity.id, title: 'Draft the rollback runbook', priority: 'HIGH' },
    });
    const meeting = await harness.prisma.meeting.create({
      data: {
        ownerId: identity.id,
        title: 'Weekly billing sync',
        filename: 'sync.m4a',
        mimeType: 'audio/x-m4a',
        sizeBytes: 1_000,
        storageKey: `meetings/${identity.id}/sync`,
        status: 'READY',
        durationMs: 60_000,
        summary: 'The billing sync agreed a schema freeze until the cutover on the 12th.',
        keyPoints: ['Schema freeze until cutover', 'Cutover on the 12th'],
        transcribedAt: new Date(),
        summarisedAt: new Date(),
        actionItems: {
          create: [
            { ownerId: identity.id, position: 0, description: 'Confirm the cutover window with finance', dueHint: 'this week' },
            { ownerId: identity.id, position: 1, description: 'Update the status page template' },
          ],
        },
      },
    });
    const index = harness.app.get(SearchIndexingWorker) as unknown as { handle(job: { data: object }): Promise<void> };
    await index.handle({ data: { aggregateType: 'Task', aggregateId: task.id } });
    await index.handle({ data: { aggregateType: 'Meeting', aggregateId: meeting.id } });
  });

  afterAll(async () => {
    await harness?.stop();
  });

  it('routes at least 90% of a hand-labelled set to the right specialists', { timeout: 1_800_000 }, async () => {
    const runner = harness.app.get(AgentRunner);
    const context = requestContext(new Date());
    const misses: string[] = [];
    let cached = 0;

    for (const [question, ...accepted] of ROUTING_SET) {
      let asked = new Set<string>();
      for (let attempt = 1; ; attempt += 1) {
        asked = new Set<string>();
        const orchestrator = buildOrchestrator(async (agent, query) => {
          asked.add(agent);
          return { ok: true, answer: `(${agent} specialist) Nothing notable for: ${query.slice(0, 80)}`, proposedChanges: [] };
        });
        const result = await runner.run(orchestrator, question, { context, maxToolCallsPerTurn: 4 });
        cached += result.usage.cachedTokens;
        if (result.ok || !/rate limited/.test(result.answer) || attempt >= 4) break;
        await new Promise((resolve) => setTimeout(resolve, 30_000));
      }

      const chosen = [...asked].sort();
      const correct = accepted.some((expected) => [...expected].sort().join(',') === chosen.join(','));
      if (!correct) misses.push(`${question} → [${chosen.join(', ')}] (expected ${accepted.map((set) => `[${set.join(', ')}]`).join(' or ')})`);
    }

    const accuracy = (ROUTING_SET.length - misses.length) / ROUTING_SET.length;
    console.log(
      `Routing accuracy: ${(accuracy * 100).toFixed(1)}% (${ROUTING_SET.length - misses.length}/${ROUTING_SET.length}); ` +
        `cached prompt tokens: ${cached}`,
    );
    if (misses.length > 0) console.log(`Misses:\n  ${misses.join('\n  ')}`);
    expect(accuracy).toBeGreaterThanOrEqual(0.9);
  });

  /** A turn that hit the free tier's per-minute limit is retried once after a pause. */
  const chatOnce = async (message: string) => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await harness.http
        .post(`${API}/assistant/chat`)
        .set('Authorization', `Bearer ${session.accessToken}`)
        .send({ message });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const limited = /rate limited/.test(response.body.reply.content as string);
      if (!limited || attempt >= 3) return response;
      await new Promise((resolve) => setTimeout(resolve, 45_000));
    }
  };

  it('answers a multi-domain question end to end, citing both domains', { timeout: 400_000 }, async () => {
    const response = await chatOnce('Summarise my last meeting and list my open tasks.');

    console.log('Multi-domain reply:\n', response.body.reply.content);
    const agents = response.body.reply.delegations.map((delegation: { agent: string }) => delegation.agent);
    expect(agents).toEqual(expect.arrayContaining(['meeting', 'task']));
    expect(response.body.reply.content).toMatch(/freeze|cutover/i);
    expect(response.body.reply.content).toMatch(/rollback runbook/i);
    expect(response.body.reply.citations.map((citation: { type: string }) => citation.type)).toEqual(
      expect.arrayContaining(['MEETING', 'TASK']),
    );
  });

  it('sequences a dependent request across specialists and lands in the confirmation gate', { timeout: 400_000 }, async () => {
    const before = await harness.prisma.task.count();
    const response = await chatOnce("Create tasks from my last meeting's action items.");

    console.log('Dependent reply:\n', JSON.stringify(response.body.reply, null, 2));
    const agents = response.body.reply.delegations.map((delegation: { agent: string }) => delegation.agent);
    // Meeting first (to learn the items), then the task specialist.
    expect(agents.indexOf('meeting')).toBeGreaterThanOrEqual(0);
    expect(agents.lastIndexOf('task')).toBeGreaterThan(agents.indexOf('meeting'));
    expect(response.body.pendingActions.length).toBeGreaterThanOrEqual(2);
    expect(response.body.pendingActions.every((action: { kind: string; status: string }) => action.kind === 'create_task' && action.status === 'PENDING')).toBe(true);
    expect(response.body.pendingActions.map((action: { summary: string }) => action.summary).join(' ')).toMatch(/cutover/i);
    // Proposed, not done.
    expect(await harness.prisma.task.count()).toBe(before);
  });
});
