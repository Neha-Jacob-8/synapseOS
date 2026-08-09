import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { QUEUE_NAMES } from '@synapseos/contracts';
import { TestHarness } from './harness';
import { OutboxRelay } from '../../src/modules/outbox/outbox-relay.service';
import { JobQueues } from '../../src/shared/jobs/jobs.module';

/**
 * The relay against a real Postgres and a real Redis.
 *
 * `drain()` is driven explicitly rather than waiting on the poll interval —
 * a test that sleeps for a timer is a test that is flaky on a loaded machine.
 */
describe('outbox relay', () => {
  let harness: TestHarness;
  let relay: OutboxRelay;
  let queues: JobQueues;

  beforeAll(async () => {
    harness = await TestHarness.start();
    relay = harness.app.get(OutboxRelay);
    queues = harness.app.get(JobQueues);
  });

  afterAll(async () => {
    await harness?.stop();
  });

  beforeEach(async () => {
    await harness.reset();
  });

  const record = (eventName: string, aggregateId = '11111111-1111-4111-8111-111111111111') =>
    harness.prisma.outboxEvent.create({
      data: {
        eventName,
        aggregateType: 'Task',
        aggregateId,
        payload: { taskId: aggregateId },
        correlationId: 'test-correlation',
      },
    });

  it('publishes a pending event and marks it handled', async () => {
    const event = await record('tasks.created');

    expect(await relay.drain()).toBe(1);

    const after = await harness.prisma.outboxEvent.findUnique({ where: { id: event.id } });
    expect(after?.publishedAt).not.toBeNull();

    const depth = await queues.depth(QUEUE_NAMES.SEARCH_INDEXING);
    expect(depth.waiting).toBe(1);
  });

  it('does not publish the same event twice', async () => {
    await record('tasks.created');

    expect(await relay.drain()).toBe(1);
    // Second pass finds nothing pending — the row is marked, so at-least-once
    // delivery does not become every-second-delivery.
    expect(await relay.drain()).toBe(0);

    const depth = await queues.depth(QUEUE_NAMES.SEARCH_INDEXING);
    expect(depth.waiting).toBe(1);
  });

  it('collapses a redelivered event into the job already queued', async () => {
    const event = await record('tasks.created');
    await relay.drain();

    // Simulate the crash window: published to the queue, died before marking.
    await harness.prisma.outboxEvent.update({
      where: { id: event.id },
      data: { publishedAt: null },
    });

    await relay.drain();

    // Still one job. The `outbox:<id>` job id is what makes at-least-once
    // delivery safe — without it this would be duplicated work.
    const depth = await queues.depth(QUEUE_NAMES.SEARCH_INDEXING);
    expect(depth.waiting).toBe(1);
  });

  it('routes each event name to its own queue', async () => {
    await record('tasks.created');
    await record('documents.ingested', '22222222-2222-4222-8222-222222222222');

    await relay.drain();

    expect((await queues.depth(QUEUE_NAMES.SEARCH_INDEXING)).waiting).toBe(1);
    expect((await queues.depth(QUEUE_NAMES.DOCUMENT_INGESTION)).waiting).toBe(1);
  });

  it('marks an unroutable event handled instead of spinning on it', async () => {
    const event = await record('something.nobody.routes');

    await relay.drain();

    const after = await harness.prisma.outboxEvent.findUnique({ where: { id: event.id } });
    // Logged loudly, but not left pending: one unrouted row must not make the
    // relay re-read it on every poll forever.
    expect(after?.publishedAt).not.toBeNull();
  });

  it('publishes oldest first', async () => {
    const older = await record('tasks.created', '33333333-3333-4333-8333-333333333333');
    await harness.prisma.outboxEvent.update({
      where: { id: older.id },
      data: { occurredAt: new Date('2020-01-01T00:00:00.000Z') },
    });
    await record('tasks.completed', '44444444-4444-4444-8444-444444444444');

    expect(await relay.drain()).toBe(2);

    const rows = await harness.prisma.outboxEvent.findMany({ orderBy: { publishedAt: 'asc' } });
    expect(rows[0]?.eventName).toBe('tasks.created');
  });

  it('reports events that have exhausted their attempts', async () => {
    const event = await record('tasks.created');
    await harness.prisma.outboxEvent.update({
      where: { id: event.id },
      data: { attempts: 10, lastError: 'redis unavailable' },
    });

    // Skipped by the drain, and surfaced separately: a growing count here means
    // domain writes are landing while their follow-up work silently is not.
    expect(await relay.drain()).toBe(0);
    expect(await relay.stuckCount()).toBe(1);
  });
});
