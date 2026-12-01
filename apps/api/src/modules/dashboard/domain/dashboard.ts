/**
 * The dashboard read model (Phase 9).
 *
 * `DashboardData` is what the projection stores; `DashboardView` is what the
 * API returns. The split is about TIME: whether a task is overdue changes at
 * midnight with no event to say so, so the projection stores due dates and
 * the view works out "overdue" and "due this week" against the clock on every
 * read. Everything else is stored as it will be shown.
 */

export interface ProjectedTask {
  readonly id: string;
  readonly title: string;
  readonly status: 'TODO' | 'IN_PROGRESS';
  readonly priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
  readonly dueAt: string | null;
}

export interface ProjectedMeeting {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly heldAt: string;
  readonly undecidedActionItems: number;
}

export interface ProjectedDocument {
  readonly id: string;
  readonly filename: string;
  readonly status: string;
  readonly uploadedAt: string;
}

export interface DashboardData {
  /** Open tasks (TODO and IN_PROGRESS), soonest due first, capped. */
  readonly openTasks: readonly ProjectedTask[];
  readonly openTaskCount: number;
  /** Completion times over the last 30 days, for "done this week". */
  readonly recentCompletions: readonly string[];
  readonly recentMeetings: readonly ProjectedMeeting[];
  readonly recentDocuments: readonly ProjectedDocument[];
  readonly undecidedActionItems: number;
  readonly processing: { readonly documents: number; readonly meetings: number };
  readonly failed: { readonly documents: number; readonly meetings: number };
}

export interface DashboardView {
  readonly tasks: {
    readonly open: number;
    readonly inProgress: number;
    readonly overdue: number;
    readonly dueToday: number;
    readonly dueThisWeek: number;
    readonly completedThisWeek: number;
  };
  readonly upcomingTasks: ReadonlyArray<ProjectedTask & { readonly overdue: boolean }>;
  readonly recentMeetings: readonly ProjectedMeeting[];
  readonly recentDocuments: readonly ProjectedDocument[];
  readonly undecidedActionItems: number;
  readonly processing: DashboardData['processing'];
  readonly failed: DashboardData['failed'];
  readonly refreshedAt: string;
}

export const UPCOMING_TASKS = 5;
const DAY = 24 * 60 * 60 * 1000;

const startOfUtcDay = (now: Date): number =>
  Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());

export const viewOf = (data: DashboardData, refreshedAt: Date, now: Date): DashboardView => {
  const today = startOfUtcDay(now);
  const tomorrow = today + DAY;
  const weekEnd = today + 7 * DAY;
  const due = (task: ProjectedTask): number | null => (task.dueAt === null ? null : Date.parse(task.dueAt));
  const isOverdue = (task: ProjectedTask): boolean => {
    const at = due(task);
    return at !== null && at < now.getTime();
  };

  return {
    tasks: {
      open: data.openTaskCount,
      inProgress: data.openTasks.filter((task) => task.status === 'IN_PROGRESS').length,
      overdue: data.openTasks.filter(isOverdue).length,
      dueToday: data.openTasks.filter((task) => {
        const at = due(task);
        return at !== null && at >= now.getTime() && at < tomorrow;
      }).length,
      dueThisWeek: data.openTasks.filter((task) => {
        const at = due(task);
        return at !== null && at >= now.getTime() && at < weekEnd;
      }).length,
      completedThisWeek: data.recentCompletions.filter((at) => Date.parse(at) >= today - 6 * DAY).length,
    },
    // Overdue first, then soonest due; undated work after anything dated.
    upcomingTasks: data.openTasks.slice(0, UPCOMING_TASKS).map((task) => ({ ...task, overdue: isOverdue(task) })),
    recentMeetings: data.recentMeetings,
    recentDocuments: data.recentDocuments,
    undecidedActionItems: data.undecidedActionItems,
    processing: data.processing,
    failed: data.failed,
    refreshedAt: refreshedAt.toISOString(),
  };
};

/**
 * Fingerprint of the open-task set, for deciding when recommendations are
 * stale. Order-independent, and only over what a recommendation reasons
 * about — a renamed task changes it, a refreshed snapshot of the same tasks
 * does not.
 */
export const tasksFingerprint = (tasks: readonly ProjectedTask[]): string => {
  const canonical = [...tasks]
    .map((task) => `${task.id}|${task.title}|${task.status}|${task.priority}|${task.dueAt ?? ''}`)
    .sort()
    .join('\n');
  // FNV-1a, 64-bit as two 32-bit halves: stable, dependency-free, and this is
  // a change detector, not a security boundary.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < canonical.length; index += 1) {
    const code = canonical.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x811c9dc5) >>> 0;
  }
  return `${tasks.length}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
};

export interface Recommendation {
  readonly taskId: string;
  readonly title: string;
  readonly reason: string;
}
