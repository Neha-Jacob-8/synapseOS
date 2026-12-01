import { Injectable, Logger } from '@nestjs/common';
import { Clock, type WorkspaceScope } from '../../../shared/kernel';
import { tasksFingerprint, viewOf, type DashboardView, type Recommendation } from '../domain/dashboard';
import { DashboardSource, DashboardStore, TaskPrioritiser, type StoredSnapshot } from './dashboard.ports';

/**
 * Rebuild one user's snapshot. Called by the projection worker for every
 * event about that user, and by a read that finds no snapshot yet.
 *
 * `notBefore` collapses bursts: an event enqueued at T is already reflected in
 * any snapshot built after T (the event was committed with its data, before
 * the relay picked it up), so twenty events from one bulk change cost one
 * rebuild, not twenty.
 */
@Injectable()
export class RefreshDashboardUseCase {
  constructor(
    private readonly store: DashboardStore,
    private readonly source: DashboardSource,
    private readonly clock: Clock,
  ) {}

  async execute(ownerId: string, notBefore?: Date): Promise<StoredSnapshot | 'fresh'> {
    if (notBefore !== undefined) {
      const current = await this.store.find(ownerId);
      if (current !== null && current.refreshedAt >= notBefore) return 'fresh';
    }

    const now = this.clock.now();
    const data = await this.source.compute(ownerId, now);
    const version = tasksFingerprint(data.openTasks);
    await this.store.save(ownerId, data, version, now);
    return (await this.store.find(ownerId))!;
  }
}

@Injectable()
export class GetDashboardUseCase {
  constructor(
    private readonly store: DashboardStore,
    private readonly refresh: RefreshDashboardUseCase,
    private readonly clock: Clock,
  ) {}

  /** One primary-key read in the steady state. */
  async execute(scope: WorkspaceScope): Promise<DashboardView> {
    const ownerId = scope.subjectUserId;
    let snapshot = await this.store.find(ownerId);
    if (snapshot === null) {
      // First visit, or the projection was wiped: build it now.
      const built = await this.refresh.execute(ownerId);
      snapshot = built === 'fresh' ? await this.store.find(ownerId) : built;
    }
    return viewOf(snapshot!.data, snapshot!.refreshedAt, this.clock.now());
  }
}

export type RecommendationsResult =
  | { readonly status: 'unavailable' }
  | { readonly status: 'empty' }
  | {
      readonly status: 'ready';
      readonly items: readonly Recommendation[];
      readonly generatedAt: Date;
      /** True when served from cache because the task set has not changed. */
      readonly cached: boolean;
    };

/**
 * What to work on next. Recomputed only when the open-task set has changed
 * since the last suggestion (§3.4) — at most once per change, and only for
 * someone who actually looks, rather than for every user on every edit.
 */
@Injectable()
export class GetRecommendationsUseCase {
  private readonly logger = new Logger(GetRecommendationsUseCase.name);

  constructor(
    private readonly store: DashboardStore,
    private readonly refresh: RefreshDashboardUseCase,
    private readonly prioritiser: TaskPrioritiser,
    private readonly clock: Clock,
  ) {}

  async execute(scope: WorkspaceScope): Promise<RecommendationsResult> {
    if (!this.prioritiser.isAvailable) return { status: 'unavailable' };

    const ownerId = scope.subjectUserId;
    let snapshot = await this.store.find(ownerId);
    if (snapshot === null) {
      const built = await this.refresh.execute(ownerId);
      snapshot = built === 'fresh' ? await this.store.find(ownerId) : built;
    }
    const current = snapshot!;
    if (current.data.openTasks.length === 0) return { status: 'empty' };

    if (
      current.recommendations !== null &&
      current.recommendationsVersion === current.tasksVersion &&
      current.recommendationsGeneratedAt !== null
    ) {
      return {
        status: 'ready',
        items: current.recommendations,
        generatedAt: current.recommendationsGeneratedAt,
        cached: true,
      };
    }

    const now = this.clock.now();
    let items: readonly Recommendation[];
    try {
      items = await this.prioritiser.prioritise(current.data.openTasks, now);
    } catch (error) {
      this.logger.warn({ err: error, ownerId }, 'Task prioritisation failed');
      return { status: 'unavailable' };
    }
    await this.store.saveRecommendations(ownerId, current.tasksVersion, items, now);
    return { status: 'ready', items, generatedAt: now, cached: false };
  }
}
