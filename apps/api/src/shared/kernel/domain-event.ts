/**
 * Domain events — the second of the two sanctioned cross-module channels
 * (IMPLEMENTATION_PLAN.md §2.1). Use a published contract when module A needs
 * data from module B synchronously; use an event when A needs to *react* to
 * something in B without either knowing about the other.
 */

export abstract class DomainEvent {
  /** Stable dotted name, e.g. `tasks.created`. Used for routing and logging. */
  abstract readonly eventName: string;

  /** When the fact occurred — not when it was dispatched. */
  readonly occurredAt: Date;

  /** Correlates an event back to the request that produced it. */
  readonly correlationId: string | null;

  protected constructor(params: { occurredAt?: Date; correlationId?: string | null }) {
    this.occurredAt = params.occurredAt ?? new Date();
    this.correlationId = params.correlationId ?? null;
  }
}

/**
 * Entities collect events rather than publishing them directly, so that nothing
 * is emitted for a transaction that later rolls back. The application layer
 * drains them and hands them to the outbox inside the same transaction (§3.2).
 */
export abstract class AggregateRoot {
  #pendingEvents: DomainEvent[] = [];

  protected recordEvent(event: DomainEvent): void {
    this.#pendingEvents.push(event);
  }

  /** Returns and clears pending events. Called by the persistence layer. */
  pullEvents(): DomainEvent[] {
    const events = this.#pendingEvents;
    this.#pendingEvents = [];
    return events;
  }

  get hasPendingEvents(): boolean {
    return this.#pendingEvents.length > 0;
  }
}
