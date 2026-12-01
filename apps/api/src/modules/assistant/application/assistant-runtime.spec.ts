import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  IdGenerator,
  NotFoundError,
  ServiceUnavailableError,
  UserId,
  type WorkspaceScope,
} from '../../../shared/kernel';
import { buildDocumentAgent } from './agents/document-agent';
import { buildMeetingAgent } from './agents/meeting-agent';
import { buildSearchAgent } from './agents/search-agent';
import { buildTaskAgent } from './agents/task-agent';
import { defineTool, type Agent } from './runtime/agent';
import { AgentRunner } from './runtime/agent-runner';
import { ScriptedChatModel, answer, callTools, toolResults } from './testing/scripted-chat-model';

const scope = { subjectUserId: UserId('44444444-4444-4444-8444-444444444444') } as WorkspaceScope;

class SequentialIds extends IdGenerator {
  private next = 0;
  uuid(): string {
    this.next += 1;
    return `00000000-0000-4000-8000-${String(this.next).padStart(12, '0')}`;
  }
}

/** Deps are never called by the structural tests; they only need to exist. */
const unused = {} as never;
const allAgents = (): Agent[] => [
  buildTaskAgent(scope, { listTasks: unused, getTask: unused, clock: unused }),
  buildMeetingAgent(scope, {
    listMeetings: unused,
    getMeeting: unused,
    getTranscript: unused,
    listActionItems: unused,
  }),
  buildDocumentAgent(scope, { listDocuments: unused, getDocument: unused }),
  buildSearchAgent(scope, { search: unused }),
];

describe('agent tool boundaries (§3.1, Phase 7 exit criterion 4)', () => {
  it('gives each agent exactly its own domain tools', () => {
    // Asserted structurally: adding a stray tool to any agent fails here.
    expect(Object.fromEntries(allAgents().map((agent) => [agent.name, agent.tools.map((tool) => tool.name)]))).toEqual({
      task: ['list_tasks', 'get_task', 'create_task', 'update_task_priority', 'complete_task'],
      meeting: ['list_recent_meetings', 'get_meeting_detail', 'get_meeting_transcript', 'list_action_items'],
      document: ['list_documents', 'get_document_summary', 'get_document'],
      search: ['search_workspace'],
    });
  });

  it('exposes no parameter that could name another user, in any tool', () => {
    const forbidden = /user|owner|subject|scope|account|employee|person/i;
    for (const agent of allAgents()) {
      for (const tool of agent.tools) {
        const properties = Object.keys((tool.parameters['properties'] ?? {}) as object);
        for (const property of properties) {
          expect(property, `${agent.name}.${tool.name}`).not.toMatch(forbidden);
        }
        expect(tool.parameters['additionalProperties'], `${agent.name}.${tool.name}`).toBe(false);
      }
    }
  });

  it('rejects an undeclared argument in every tool rather than ignoring it', () => {
    for (const agent of allAgents()) {
      for (const tool of agent.tools) {
        const result = tool.input.safeParse({ owner_id: scope.subjectUserId });
        expect(result.success, `${agent.name}.${tool.name}`).toBe(false);
      }
    }
  });

  it('keeps system prompts free of per-request data, so they stay cacheable', () => {
    for (const agent of allAgents()) {
      expect(agent.systemPrompt).not.toMatch(/\d{4}-\d{2}-\d{2}/);
      expect(agent.systemPrompt).not.toContain(scope.subjectUserId);
    }
  });

  it('uses the effort levels from §3.4', () => {
    expect(Object.fromEntries(allAgents().map((agent) => [agent.name, agent.effort]))).toEqual({
      task: 'medium',
      meeting: 'high',
      document: 'medium',
      search: 'low',
    });
  });
});

describe('AgentRunner', () => {
  let model: ScriptedChatModel;
  let runner: AgentRunner;
  let calls: unknown[];

  const echoAgent = (): Agent => ({
    name: 'task',
    systemPrompt: 'You are a test agent.',
    effort: 'low',
    tools: [
      defineTool({
        name: 'echo',
        description: 'Echo',
        parameters: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
        input: z.object({ text: z.string() }).strict(),
        run: async (input) => {
          calls.push(input);
          if (input.text === 'missing') throw new NotFoundError('Task', 'tasks.not_found');
          if (input.text === 'crash') throw new Error('connection string postgres://secret');
          return { echoed: input.text };
        },
      }),
      defineTool({
        name: 'propose',
        description: 'Propose',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        input: z.object({}).strict(),
        run: async (_input, context) => ({
          pendingActionId: context.propose({
            kind: 'complete_task',
            summary: 'Mark "x" as done',
            args: { taskId: '11111111-1111-4111-8111-111111111111' },
          }),
        }),
      }),
    ],
  });

  beforeEach(() => {
    model = new ScriptedChatModel();
    runner = new AgentRunner(model, new SequentialIds());
    calls = [];
  });

  it('runs tool calls, feeds results back, and returns the answer with usage', async () => {
    model.script(
      () => callTools({ name: 'echo', args: { text: 'a' } }, { name: 'echo', args: { text: 'b' } }),
      (turn) => {
        expect(toolResults(turn)).toEqual([{ echoed: 'a' }, { echoed: 'b' }]);
        return answer('Done.');
      },
    );

    const result = await runner.run(echoAgent(), 'go', { context: 'Today is Wednesday, 2026-12-02 (UTC).' });

    expect(result).toMatchObject({ ok: true, answer: 'Done.', iterations: 2 });
    expect(result.usage).toEqual({ promptTokens: 200, completionTokens: 40, cachedTokens: 0 });
    expect(model.turns[0]!.messages[1]).toEqual({
      role: 'user',
      content: 'Today is Wednesday, 2026-12-02 (UTC).\n\ngo',
    });
  });

  it('refuses an injected argument before the tool ever runs', async () => {
    model.script(
      () => callTools({ name: 'echo', args: { text: 'a', owner_id: 'someone-else' } }),
      (turn) => {
        expect(toolResults(turn)[0]).toMatchObject({ error: expect.stringContaining('Invalid arguments') });
        return answer('I cannot do that.');
      },
    );

    const result = await runner.run(echoAgent(), 'go');
    expect(calls).toEqual([]);
    expect(result.toolCalls).toEqual([
      expect.objectContaining({ name: 'echo', ok: false }),
    ]);
  });

  it('reports an unknown tool, bad JSON, and errors as results the model can recover from', async () => {
    model.script(
      () =>
        callTools(
          { name: 'list_everyone', args: {} },
          { name: 'echo', args: '{not json' },
          { name: 'echo', args: { text: 'missing' } },
          { name: 'echo', args: { text: 'crash' } },
        ),
      (turn) => {
        const results = toolResults(turn) as Array<{ error: string }>;
        expect(results[0]!.error).toMatch(/Unknown tool/);
        expect(results[1]!.error).toMatch(/not valid JSON/);
        expect(results[2]!.error).toMatch(/Task not found|not found/i);
        // Internal details never reach the model, or an answer.
        expect(results[3]!.error).toBe('The tool failed unexpectedly.');
        expect(JSON.stringify(results)).not.toContain('postgres://');
        return answer('Partial answer.');
      },
    );

    const result = await runner.run(echoAgent(), 'go');
    expect(result.ok).toBe(true);
    expect(result.toolCalls.map((call) => call.ok)).toEqual([false, false, false, false]);
  });

  it('collects proposals without performing them', async () => {
    model.script(() => callTools({ name: 'propose', args: {} }), () => answer('Waiting for your confirmation.'));

    const result = await runner.run(echoAgent(), 'finish x');
    expect(result.pendingActions).toEqual([
      {
        id: '00000000-0000-4000-8000-000000000001',
        kind: 'complete_task',
        summary: 'Mark "x" as done',
        args: { taskId: '11111111-1111-4111-8111-111111111111' },
      },
    ]);
  });

  it('turns a refusal into an unsuccessful result rather than an exception', async () => {
    model.script(() => ({ ...answer(''), finishReason: 'refused' }));
    const result = await runner.run(echoAgent(), 'go');
    expect(result).toMatchObject({ ok: false, answer: expect.stringContaining('declined') });
  });

  it('stops a looping agent at the step limit', async () => {
    model.script(...Array.from({ length: 6 }, () => () => callTools({ name: 'echo', args: { text: 'again' } })));
    const result = await runner.run(echoAgent(), 'go');
    expect(result).toMatchObject({ ok: false, iterations: 6 });
    expect(result.answer).toMatch(/could not finish/);
  });

  it('refuses to run at all without a model', async () => {
    model.available = false;
    await expect(runner.run(echoAgent(), 'go')).rejects.toBeInstanceOf(ServiceUnavailableError);
  });
});

describe('orchestrator boundaries (Phase 8 exit criteria 3 and 4)', () => {
  it('holds exactly the four delegation tools, each taking only a question', async () => {
    const { buildOrchestrator } = await import('./orchestrator/orchestrator');
    const orchestrator = buildOrchestrator(async () => ({ ok: true, answer: '', proposedChanges: [] }));

    expect(orchestrator.tools.map((tool) => tool.name)).toEqual([
      'ask_task_agent',
      'ask_meeting_agent',
      'ask_document_agent',
      'ask_search_agent',
    ]);
    for (const tool of orchestrator.tools) {
      expect(Object.keys(tool.parameters['properties'] as object)).toEqual(['query']);
      expect(tool.input.safeParse({ query: 'x', agent: 'payroll' }).success).toBe(false);
    }
  });

  it('gives WorkspaceScope no way to turn one scope into another', async () => {
    const { WorkspaceScope } = await import('../../../shared/kernel');
    // The only static is the authorizing constructor...
    const statics = Object.getOwnPropertyNames(WorkspaceScope).filter(
      (name) => !['length', 'name', 'prototype'].includes(name),
    );
    expect(statics).toEqual(['authorize']);
    // ...and no instance method returns a scope: there are only getters.
    const methods = Object.getOwnPropertyNames(WorkspaceScope.prototype).filter((name) => {
      if (name === 'constructor') return false;
      const descriptor = Object.getOwnPropertyDescriptor(WorkspaceScope.prototype, name)!;
      return typeof descriptor.value === 'function';
    });
    expect(methods).toEqual([]);
  });
});
