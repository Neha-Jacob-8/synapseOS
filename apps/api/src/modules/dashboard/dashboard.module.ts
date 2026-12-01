import { Module } from '@nestjs/common';
import { DashboardSource, DashboardStore, TaskPrioritiser } from './application/dashboard.ports';
import {
  GetDashboardUseCase,
  GetRecommendationsUseCase,
  RefreshDashboardUseCase,
} from './application/dashboard.use-cases';
import { DashboardProjectionWorker } from './infrastructure/dashboard-projection.worker';
import { GroqTaskPrioritiser } from './infrastructure/groq-task-prioritiser';
import { PrismaDashboardSource, PrismaDashboardStore } from './infrastructure/prisma-dashboard';
import { DashboardController } from './interface/http/dashboard.controller';

/**
 * Dashboard & recommendations (Phase 9): a read model kept current by domain
 * events, so the landing page is one primary-key read. Depends on no other
 * module's code — it learns about changes from the outbox, like search.
 */
@Module({
  controllers: [DashboardController],
  providers: [
    { provide: DashboardStore, useClass: PrismaDashboardStore },
    { provide: DashboardSource, useClass: PrismaDashboardSource },
    { provide: TaskPrioritiser, useClass: GroqTaskPrioritiser },
    RefreshDashboardUseCase,
    GetDashboardUseCase,
    GetRecommendationsUseCase,
    DashboardProjectionWorker,
  ],
})
export class DashboardModule {}
