import { describe, expect, it } from 'vitest';
import { tasksFingerprint, viewOf, type DashboardData, type ProjectedTask } from './dashboard';

const NOW = new Date('2026-12-02T15:00:00.000Z'); // a Wednesday afternoon, UTC
const HOUR = 60 * 60 * 1000;

const task = (id: string, dueAt: string | null, extra: Partial<ProjectedTask> = {}): ProjectedTask => ({
  id,
  title: `Task ${id}`,
  status: 'TODO',
  priority: 'MEDIUM',
  dueAt,
  ...extra,
});

const data = (openTasks: ProjectedTask[], recentCompletions: string[] = []): DashboardData => ({
  openTasks,
  openTaskCount: openTasks.length,
  recentCompletions,
  recentMeetings: [],
  recentDocuments: [],
  undecidedActionItems: 0,
  processing: { documents: 0, meetings: 0 },
  failed: { documents: 0, meetings: 0 },
});

describe('viewOf', () => {
  it('works out overdue, today and this week against the clock, not the projection', () => {
    const view = viewOf(
      data([
        task('late', new Date(NOW.getTime() - HOUR).toISOString()),
        task('tonight', new Date(NOW.getTime() + 2 * HOUR).toISOString(), { status: 'IN_PROGRESS' }),
        task('friday', '2026-12-04T09:00:00.000Z'),
        task('next-month', '2027-01-04T09:00:00.000Z'),
        task('undated', null),
      ]),
      NOW,
      NOW,
    );

    expect(view.tasks).toEqual({
      open: 5,
      inProgress: 1,
      overdue: 1,
      dueToday: 1,
      dueThisWeek: 2,
      completedThisWeek: 0,
    });
    expect(view.upcomingTasks.map((item) => [item.id, item.overdue])).toEqual([
      ['late', true],
      ['tonight', false],
      ['friday', false],
      ['next-month', false],
      ['undated', false],
    ]);
  });

  it('counts completions in the last seven days only', () => {
    const view = viewOf(
      data([], ['2026-12-01T10:00:00.000Z', '2026-11-26T10:00:00.000Z', '2026-11-20T10:00:00.000Z']),
      NOW,
      NOW,
    );
    expect(view.tasks.completedThisWeek).toBe(2);
  });

  it('the same snapshot read a day later shows yesterday\'s due task as overdue', () => {
    const snapshot = data([task('a', '2026-12-02T18:00:00.000Z')]);
    expect(viewOf(snapshot, NOW, NOW).tasks.overdue).toBe(0);
    expect(viewOf(snapshot, NOW, new Date('2026-12-03T09:00:00.000Z')).tasks.overdue).toBe(1);
  });
});

describe('tasksFingerprint', () => {
  it('ignores order but changes with anything a recommendation reasons about', () => {
    const a = task('a', null);
    const b = task('b', '2026-12-04T09:00:00.000Z');
    const base = tasksFingerprint([a, b]);

    expect(tasksFingerprint([b, a])).toBe(base);
    expect(tasksFingerprint([a, { ...b, priority: 'URGENT' }])).not.toBe(base);
    expect(tasksFingerprint([a, { ...b, dueAt: null }])).not.toBe(base);
    expect(tasksFingerprint([a, { ...b, title: 'Renamed' }])).not.toBe(base);
    expect(tasksFingerprint([a])).not.toBe(base);
  });
});
