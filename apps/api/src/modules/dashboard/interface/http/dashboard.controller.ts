import { RateLimit } from '../../../../shared/rate-limit/rate-limit';
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { WorkspaceScope } from '../../../../shared/kernel';
import { RequiresWorkspaceScope, Scope } from '../../../../shared/auth';
import { GetDashboardUseCase, GetRecommendationsUseCase } from '../../application/dashboard.use-cases';
import { DashboardResponse, RecommendationsResponse } from './dashboard.dto';

/**
 * The landing page (Phase 9). Workspace-scoped like every content route, so
 * HR elevated access sees the chosen employee's dashboard, audited.
 */
@ApiTags('dashboard')
@ApiBearerAuth('access-token')
@RequiresWorkspaceScope()
@Controller({ path: 'dashboard', version: '1' })
export class DashboardController {
  constructor(
    private readonly dashboard: GetDashboardUseCase,
    private readonly recommendations: GetRecommendationsUseCase,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'The workspace overview',
    description:
      'Task counts, upcoming tasks, recent meetings and documents, and pipeline status — from a ' +
      'precomputed read model, so this is fast enough to load on every visit.',
  })
  @ApiResponse({ status: 200, type: DashboardResponse })
  async get(@Scope() scope: WorkspaceScope): Promise<DashboardResponse> {
    const view = await this.dashboard.execute(scope);
    return {
      ...view,
      upcomingTasks: view.upcomingTasks.map((task) => ({ ...task })),
      recentMeetings: view.recentMeetings.map((meeting) => ({ ...meeting })),
      recentDocuments: view.recentDocuments.map((document) => ({ ...document })),
      processing: { ...view.processing },
      failed: { ...view.failed },
    };
  }

  @RateLimit('model')
  @Get('recommendations')
  @ApiOperation({
    summary: 'What to work on next',
    description:
      'Up to three open tasks with a short reason each. Computed by a model only when the open ' +
      'tasks have changed since the last suggestion; otherwise served from cache. Load it ' +
      'separately from the dashboard — it can take a few seconds when it has to recompute.',
  })
  @ApiResponse({ status: 200, type: RecommendationsResponse })
  async recommend(@Scope() scope: WorkspaceScope): Promise<RecommendationsResponse> {
    const result = await this.recommendations.execute(scope);
    if (result.status !== 'ready') return { status: result.status, items: [], generatedAt: null, cached: false };
    return {
      status: 'ready',
      items: result.items.map((item) => ({ ...item })),
      generatedAt: result.generatedAt.toISOString(),
      cached: result.cached,
    };
  }
}
