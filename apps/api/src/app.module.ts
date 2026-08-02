import { Module } from '@nestjs/common';
import { ConfigModule } from './shared/config/config.module';
import { LoggingModule } from './shared/logging/logging.module';
import { PersistenceModule } from './shared/persistence/persistence.module';
import { HealthModule } from './modules/health/health.module';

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

    // Feature modules
    HealthModule,
    // Phase 1: IdentityModule, AuditModule
    // Phase 3: TasksModule
    // Phase 4: DocumentsModule
    // Phase 5: SearchModule
    // Phase 6: MeetingsModule
    // Phase 7: assistant sub-agents
    // Phase 8: assistant orchestrator
    // Phase 9: DashboardModule
  ],
})
export class AppModule {}
