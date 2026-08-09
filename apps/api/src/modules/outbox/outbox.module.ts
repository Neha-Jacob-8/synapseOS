import { Module } from '@nestjs/common';
import { OutboxRelay } from './outbox-relay.service';

/**
 * The transactional outbox relay (§3.2).
 *
 * A module of its own rather than part of `shared/jobs`, because it is a
 * running process with a lifecycle, not a utility. Feature modules never
 * import it: they record events on their aggregates and the repository writes
 * them inside the domain transaction. Nothing in a use case knows the relay
 * exists, which is what lets the queue topology change without touching a
 * single producer.
 */
@Module({
  providers: [OutboxRelay],
  exports: [OutboxRelay],
})
export class OutboxModule {}
