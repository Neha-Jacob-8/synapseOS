import { randomUUID } from 'node:crypto';

/**
 * Identifier generation port — the same argument as `Clock`.
 *
 * Entities need their id at construction time (a `WorkspaceScope` or an audit
 * entry referring to an object with no id yet is not expressible), so ids are
 * generated in the application layer and passed in, not defaulted by the
 * database. Injecting the generator keeps assertions on "which id ended up
 * where" deterministic.
 */
export abstract class IdGenerator {
  abstract uuid(): string;
}

export class RandomIdGenerator extends IdGenerator {
  uuid(): string {
    return randomUUID();
  }
}

/** Test double. Not exported from the barrel — import directly in tests. */
export class SequentialIdGenerator extends IdGenerator {
  private counter = 0;

  constructor(private readonly prefix = '00000000-0000-4000-8000') {
    super();
  }

  uuid(): string {
    this.counter += 1;
    return `${this.prefix}-${this.counter.toString(16).padStart(12, '0')}`;
  }
}
