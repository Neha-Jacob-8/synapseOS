import { Module } from '@nestjs/common';
import { ConfigModule } from './shared/config/config.module';
import { LoggingModule } from './shared/logging/logging.module';
import { PersistenceModule } from './shared/persistence/persistence.module';
import { RequestContextModule } from './shared/request-context/request-context.module';
import { JobsModule } from './shared/jobs/jobs.module';
import { StorageModule } from './shared/storage/storage.module';
import { EmbeddingModule } from './shared/embedding/embedding.module';
import { AuditModule } from './modules/audit/audit.module';
import { HealthModule } from './modules/health/health.module';
import { DocumentsModule } from './modules/documents/documents.module';
import { AssistantModule } from './modules/assistant/assistant.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { MeetingsModule } from './modules/meetings/meetings.module';
import { OutboxModule } from './modules/outbox/outbox.module';
import { SearchModule } from './modules/search/search.module';
import { TasksModule } from './modules/tasks/tasks.module';
import { IdentityModule } from './modules/identity/identity.module';

/**
 * Composition root.
 *
 * Shared infrastructure is registered first (it is `@Global`), then feature
 * modules. Feature modules are listed here and nowhere else — a module that
 * needs another module's capability declares that in its own `imports` via the
 * target's root barrel, never by reaching into its internals (§2.3).
 */
@Module({
  imports: [
    // Shared infrastructure
    ConfigModule,
    LoggingModule,
    PersistenceModule,
    RequestContextModule,
    JobsModule,
    StorageModule,
    EmbeddingModule,

    // Feature modules.
    // AuditModule precedes IdentityModule: identity's use cases resolve
    // `AuditTrail`, and the module that binds a port must be registered before
    // the module that injects it.
    AuditModule,
    IdentityModule,
    HealthModule,
    TasksModule,
    DocumentsModule,
    MeetingsModule,
    DashboardModule,
    AssistantModule,
    SearchModule,

    // Drains outbox_events into BullMQ. Feature modules do not import it —
    // they record events, the repository writes them in the domain
    // transaction, and this publishes them (§3.2).
    OutboxModule,
    // Phase 7: assistant sub-agents
    // Phase 8: assistant orchestrator
    // Phase 9: DashboardModule
  ],
})
export class AppModule {}
