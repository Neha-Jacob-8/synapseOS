import type { DashboardData, ProjectedTask, Recommendation } from '../domain/dashboard';

export interface StoredSnapshot {
  readonly data: DashboardData;
  readonly tasksVersion: string;
  readonly refreshedAt: Date;
  readonly recommendations: readonly Recommendation[] | null;
  readonly recommendationsVersion: string | null;
  readonly recommendationsGeneratedAt: Date | null;
}

/**
 * The read model's storage. Keyed by owner — a dashboard is only ever read
 * for the subject of an authorized scope.
 */
export abstract class DashboardStore {
  abstract find(ownerId: string): Promise<StoredSnapshot | null>;
  abstract save(ownerId: string, data: DashboardData, tasksVersion: string, refreshedAt: Date): Promise<void>;
  abstract saveRecommendations(
    ownerId: string,
    version: string,
    recommendations: readonly Recommendation[],
    generatedAt: Date,
  ): Promise<void>;
}

/** Builds a user's projection from the source of truth. */
export abstract class DashboardSource {
  abstract compute(ownerId: string, now: Date): Promise<DashboardData>;
}

/**
 * Suggests what to work on next (§3.4: low effort, cached). Optional: without
 * a model, the dashboard still renders and says recommendations are off.
 */
export abstract class TaskPrioritiser {
  abstract get isAvailable(): boolean;
  abstract prioritise(tasks: readonly ProjectedTask[], now: Date): Promise<readonly Recommendation[]>;
}
