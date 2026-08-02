/**
 * Clock port.
 *
 * Domain logic that calls `new Date()` directly is untestable — "is this task
 * overdue" becomes a test that passes today and fails next Tuesday. Injecting
 * time makes those cases deterministic.
 */

export abstract class Clock {
  abstract now(): Date;
}

export class SystemClock extends Clock {
  now(): Date {
    return new Date();
  }
}

/** Test double. Not exported from the barrel — import directly in tests. */
export class FixedClock extends Clock {
  constructor(private current: Date) {
    super();
  }

  now(): Date {
    return new Date(this.current);
  }

  set(value: Date): void {
    this.current = value;
  }

  advanceMs(milliseconds: number): void {
    this.current = new Date(this.current.getTime() + milliseconds);
  }
}
