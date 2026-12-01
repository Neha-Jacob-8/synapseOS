import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { format, formatDistanceToNow } from 'date-fns';
import { AlertCircle, Bot, CheckSquare, Clock, FileText, Lightbulb, Loader2, Mic } from 'lucide-react';
import { dashboard } from '../api/endpoints';
import { DashboardResponse } from '../api/types';
import { useAuth } from '../auth/AuthProvider';
import { Badge } from '../components/ui/Badge';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/Card';
import { useWorkspace } from '../workspace/useWorkspace';

const statusVariant = (status: string): 'success' | 'destructive' | 'pending' =>
  status === 'READY' ? 'success' : status.startsWith('FAILED') ? 'destructive' : 'pending';

export default function Dashboard() {
  const { session } = useAuth();
  const { elevated } = useWorkspace();
  const navigate = useNavigate();

  // One read of a precomputed snapshot; refreshed on a short interval so
  // processing uploads move along without a reload.
  const { data, isLoading } = useQuery({
    queryKey: ['dashboard'],
    queryFn: dashboard.get,
    refetchInterval: (query) =>
      (query.state.data?.processing.documents ?? 0) + (query.state.data?.processing.meetings ?? 0) > 0 ? 5_000 : 60_000,
  });

  // Separate request: a recompute can take a few seconds and must never hold
  // up the page.
  const { data: suggestions, isLoading: loadingSuggestions } = useQuery({
    queryKey: ['dashboard', 'recommendations'],
    queryFn: dashboard.recommendations,
  });

  const firstName = session?.user?.displayName?.split(' ')[0];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-text-base">
          {elevated ? `${elevated.subjectName}'s workspace` : `Good ${new Date().getHours() < 12 ? 'morning' : 'afternoon'}, ${firstName}`}
        </h1>
        <p className="text-text-muted mt-1">
          {data ? `Updated ${formatDistanceToNow(new Date(data.refreshedAt), { addSuffix: true })}.` : 'Your workspace at a glance.'}
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <Stat title="Overdue" value={data?.tasks.overdue} loading={isLoading} tone={data?.tasks.overdue ? 'text-status-destructive' : 'text-text-base'} onClick={() => navigate('/tasks')} />
        <Stat title="Due this week" value={data?.tasks.dueThisWeek} loading={isLoading} tone="text-status-pending" onClick={() => navigate('/tasks')} />
        <Stat title="Open tasks" value={data?.tasks.open} loading={isLoading} tone="text-accent" onClick={() => navigate('/tasks')} />
        <Stat title="Done this week" value={data?.tasks.completedThisWeek} loading={isLoading} tone="text-status-success" onClick={() => navigate('/tasks?status=DONE')} />
      </div>

      <Attention data={data} />

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle>Upcoming</CardTitle>
            <CheckSquare className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton rows={3} />
            ) : data?.upcomingTasks.length === 0 ? (
              <Empty>Nothing open. Enjoy it.</Empty>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data?.upcomingTasks.map((task) => (
                  <li key={task.id} className="flex items-center justify-between gap-3 py-2.5">
                    <Link to="/tasks" className="min-w-0 truncate text-sm font-medium hover:underline">
                      {task.title}
                    </Link>
                    <div className="flex shrink-0 items-center gap-2 text-xs text-text-muted">
                      {task.priority === 'URGENT' || task.priority === 'HIGH' ? <Badge variant="pending">{task.priority}</Badge> : null}
                      {task.overdue ? (
                        <Badge variant="destructive">Overdue</Badge>
                      ) : task.dueAt ? (
                        <span className="tabular-nums">{format(new Date(task.dueAt), 'MMM d')}</span>
                      ) : (
                        <span>No date</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <div>
              <CardTitle>Suggested next</CardTitle>
              <p className="text-xs text-text-muted mt-1">Suggestions only — nothing changes unless you change it.</p>
            </div>
            <Lightbulb className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            {loadingSuggestions ? (
              <div className="flex items-center gap-2 py-6 text-sm text-text-muted">
                <Loader2 className="h-4 w-4 animate-spin" /> Thinking about your tasks…
              </div>
            ) : suggestions?.status === 'ready' ? (
              <ol className="space-y-3">
                {suggestions.items.map((item, index) => (
                  <li key={item.taskId} className="flex gap-3">
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent/10 text-xs font-semibold text-accent">
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{item.title}</p>
                      <p className="text-xs text-text-muted">{item.reason}</p>
                    </div>
                  </li>
                ))}
              </ol>
            ) : (
              <Empty>
                {suggestions?.status === 'empty'
                  ? 'Suggestions appear once you have open tasks.'
                  : 'Suggestions are not available right now.'}
              </Empty>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle>Recent meetings</CardTitle>
            <Mic className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton rows={2} />
            ) : data?.recentMeetings.length === 0 ? (
              <Empty>
                No meetings yet. <Link to="/meetings" className="text-accent hover:underline">Upload a recording</Link>.
              </Empty>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data?.recentMeetings.map((meeting) => (
                  <li key={meeting.id} className="flex items-center justify-between gap-3 py-2.5">
                    <Link to={`/meetings/${meeting.id}`} className="min-w-0 truncate text-sm font-medium hover:underline">
                      {meeting.title}
                    </Link>
                    <div className="flex shrink-0 items-center gap-2 text-xs text-text-muted">
                      {meeting.undecidedActionItems > 0 && (
                        <Badge variant="pending">{meeting.undecidedActionItems} to review</Badge>
                      )}
                      {meeting.status !== 'READY' ? (
                        <Badge variant={statusVariant(meeting.status)}>{meeting.status.replace('_', ' ').toLowerCase()}</Badge>
                      ) : (
                        <span className="tabular-nums">{format(new Date(meeting.heldAt), 'MMM d')}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <CardTitle>Recent documents</CardTitle>
            <FileText className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            {isLoading ? (
              <Skeleton rows={2} />
            ) : data?.recentDocuments.length === 0 ? (
              <Empty>
                No documents yet. <Link to="/documents" className="text-accent hover:underline">Upload one</Link>.
              </Empty>
            ) : (
              <ul className="divide-y divide-border-subtle">
                {data?.recentDocuments.map((document) => (
                  <li key={document.id} className="flex items-center justify-between gap-3 py-2.5">
                    <Link to={`/documents/${document.id}`} className="min-w-0 truncate text-sm font-medium hover:underline">
                      {document.filename}
                    </Link>
                    {document.status === 'READY' ? (
                      <span className="shrink-0 text-xs tabular-nums text-text-muted">{format(new Date(document.uploadedAt), 'MMM d')}</span>
                    ) : (
                      <Badge variant={statusVariant(document.status)}>{document.status.replace('_', ' ').toLowerCase()}</Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      </div>

      {!elevated && (
        <Link
          to="/assistant"
          className="flex items-center gap-3 rounded-lg border border-border-subtle bg-bg-surface p-4 text-sm hover:border-accent"
        >
          <Bot className="h-5 w-5 text-accent" />
          <span>
            <span className="font-medium">Ask the assistant</span>
            <span className="text-text-muted"> — "what did we decide in my last meeting, and what's still open?"</span>
          </span>
        </Link>
      )}
    </div>
  );
}

/** Things that need a person: undecided action items, failed uploads, work in progress. */
function Attention({ data }: { data: DashboardResponse | undefined }) {
  if (!data) return null;
  const notes: Array<{ icon: React.ReactNode; text: string; to: string }> = [];
  if (data.undecidedActionItems > 0) {
    notes.push({
      icon: <Mic className="h-4 w-4 text-status-pending" />,
      text: `${data.undecidedActionItems} meeting action item${data.undecidedActionItems === 1 ? '' : 's'} waiting for you to accept or discard`,
      to: '/meetings',
    });
  }
  const failed = data.failed.documents + data.failed.meetings;
  if (failed > 0) {
    notes.push({
      icon: <AlertCircle className="h-4 w-4 text-status-destructive" />,
      text: `${failed} upload${failed === 1 ? '' : 's'} could not be processed — open ${failed === 1 ? 'it' : 'them'} to see why and retry`,
      to: data.failed.meetings > 0 ? '/meetings' : '/documents',
    });
  }
  const processing = data.processing.documents + data.processing.meetings;
  if (processing > 0) {
    notes.push({
      icon: <Clock className="h-4 w-4 animate-pulse text-text-muted" />,
      text: `${processing} upload${processing === 1 ? ' is' : 's are'} still being processed`,
      to: data.processing.meetings > 0 ? '/meetings' : '/documents',
    });
  }
  if (notes.length === 0) return null;
  return (
    <div className="space-y-2">
      {notes.map((note) => (
        <Link
          key={note.text}
          to={note.to}
          className="flex items-center gap-3 rounded-md border border-border-subtle bg-bg-surface px-4 py-2.5 text-sm hover:bg-bg-inactive"
        >
          {note.icon}
          {note.text}
        </Link>
      ))}
    </div>
  );
}

function Stat({ title, value, loading, tone, onClick }: { title: string; value?: number; loading: boolean; tone: string; onClick: () => void }) {
  return (
    <Card className="cursor-pointer hover:border-accent transition-colors" onClick={onClick}>
      <CardContent className="p-5">
        <p className="text-sm font-medium text-text-muted">{title}</p>
        {loading ? (
          <div className="mt-2 h-8 w-12 rounded bg-bg-inactive animate-pulse" />
        ) : (
          <p className={`mt-1 text-3xl font-bold tabular-nums ${tone}`}>{value ?? 0}</p>
        )}
      </CardContent>
    </Card>
  );
}

function Skeleton({ rows }: { rows: number }) {
  return (
    <div className="space-y-3 py-2">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className="h-6 rounded bg-bg-inactive animate-pulse" />
      ))}
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="py-6 text-center text-sm text-text-muted">{children}</p>;
}
