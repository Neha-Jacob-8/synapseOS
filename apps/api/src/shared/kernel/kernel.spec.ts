import { describe, expect, it } from 'vitest';
import { collect, err, ok, type Result } from './result';
import { UserId, TaskId, isUuid } from './identifiers';
import { FixedClock } from './clock';
import { DomainEvent, AggregateRoot } from './domain-event';
import { NotFoundError, ValidationError, ForbiddenError } from './errors';

const UUID_A = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const UUID_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

describe('Result', () => {
  it('short-circuits andThen on Err', () => {
    const start: Result<number, string> = err('boom');
    const outcome = start.andThen((n) => ok<number, string>(n * 2));

    expect(outcome.isErr()).toBe(true);
    if (outcome.isErr()) expect(outcome.error).toBe('boom');
  });

  it('maps Ok values and leaves Err untouched', () => {
    expect(ok<number, string>(2).map((n) => n + 1).unwrapOr(0)).toBe(3);
    expect(err<string, number>('e').map((n) => n + 1).unwrapOr(99)).toBe(99);
  });

  it('collect fails on the first Err', () => {
    const results: Result<number, string>[] = [ok(1), err('second failed'), ok(3)];
    const collected = collect(results);

    expect(collected.isErr()).toBe(true);
    if (collected.isErr()) expect(collected.error).toBe('second failed');
  });

  it('collect returns all values when every Result is Ok', () => {
    const collected = collect<number, string>([ok(1), ok(2), ok(3)]);
    expect(collected.unwrapOr([])).toEqual([1, 2, 3]);
  });
});

describe('branded identifiers', () => {
  it('accepts a valid UUID', () => {
    expect(UserId(UUID_A)).toBe(UUID_A);
  });

  it('rejects a non-UUID at the boundary', () => {
    expect(() => UserId('not-a-uuid')).toThrow(TypeError);
    expect(() => TaskId('')).toThrow(TypeError);
  });

  it('validates UUID shape', () => {
    expect(isUuid(UUID_B)).toBe(true);
    expect(isUuid('3f2504e0-4f89-41d3-9a0c')).toBe(false);
  });

  /**
   * The real payoff is compile-time and cannot be asserted at runtime: passing a
   * TaskId where a UserId is expected is a type error. That property is what
   * protects WorkspaceScope's two UserId fields from being transposed (§3.1).
   */
  it('brands are structurally distinct at the type level', () => {
    const userId = UserId(UUID_A);
    // @ts-expect-error — a UserId is not assignable to a TaskId.
    const taskId: ReturnType<typeof TaskId> = userId;
    expect(taskId).toBe(UUID_A);
  });
});

describe('Clock', () => {
  it('returns a fixed instant and advances only when told to', () => {
    const clock = new FixedClock(new Date('2026-08-02T12:00:00.000Z'));
    expect(clock.now().toISOString()).toBe('2026-08-02T12:00:00.000Z');

    clock.advanceMs(60_000);
    expect(clock.now().toISOString()).toBe('2026-08-02T12:01:00.000Z');
  });

  it('hands out defensive copies', () => {
    const clock = new FixedClock(new Date('2026-08-02T12:00:00.000Z'));
    const first = clock.now();
    first.setFullYear(1999);

    expect(clock.now().getFullYear()).toBe(2026);
  });
});

describe('AggregateRoot event collection', () => {
  class ThingHappened extends DomainEvent {
    readonly eventName = 'test.thing_happened';
    constructor(readonly thingId: string) {
      super({});
    }
  }

  class Thing extends AggregateRoot {
    doSomething(): void {
      this.recordEvent(new ThingHappened('abc'));
    }
  }

  it('buffers events until pulled, then clears', () => {
    const thing = new Thing();
    expect(thing.hasPendingEvents).toBe(false);

    thing.doSomething();
    expect(thing.hasPendingEvents).toBe(true);

    const events = thing.pullEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe('test.thing_happened');

    // Draining twice must not re-emit — that would double-publish via the outbox.
    expect(thing.pullEvents()).toHaveLength(0);
    expect(thing.hasPendingEvents).toBe(false);
  });
});

describe('domain errors', () => {
  it('derives a stable machine-readable code', () => {
    expect(new NotFoundError('Task').code).toBe('task.not_found');
    expect(new ValidationError('bad input').code).toBe('validation.failed');
    expect(new ForbiddenError().code).toBe('access.forbidden');
  });

  it('carries an immutable details bag', () => {
    const error = new ValidationError('bad', 'task.invalid_priority', { field: 'priority' });
    expect(error.details).toEqual({ field: 'priority' });
    expect(Object.isFrozen(error.details)).toBe(true);
  });

  it('preserves the subclass name for logging', () => {
    expect(new NotFoundError('Meeting').name).toBe('NotFoundError');
  });
});
