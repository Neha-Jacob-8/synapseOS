import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate, Link } from 'react-router-dom';
import { tasks, documents } from '../api/endpoints';
import { Card, CardHeader, CardTitle, CardContent } from '../components/ui/Card';
import { Badge } from '../components/ui/Badge';
import { useAuth } from '../auth/AuthProvider';
import { CheckSquare, FileText, AlertCircle, Clock, Calendar, Bot } from 'lucide-react';
import { format } from 'date-fns';

export default function Dashboard() {
  const { session } = useAuth();
  const navigate = useNavigate();

  const { data: summary, isLoading: loadingSummary } = useQuery({
    queryKey: ['tasks', 'summary'],
    queryFn: tasks.summary,
  });

  const { data: overdueTasks, isLoading: loadingOverdue } = useQuery({
    queryKey: ['tasks', 'overdue'],
    queryFn: () => tasks.list({ overdueOnly: true, status: ['TODO', 'IN_PROGRESS'], limit: 5 }),
  });

  const { data: recentDocs, isLoading: loadingDocs } = useQuery({
    queryKey: ['documents', 'recent'],
    queryFn: () => documents.list({ limit: 5 }),
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight text-text-base">
          Good {new Date().getHours() < 12 ? 'morning' : 'afternoon'}, {session?.user?.displayName?.split(' ')[0]}
        </h1>
        <p className="text-text-muted mt-1">Here is what is happening in your workspace today.</p>
      </div>

      {/* Task Summary */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
        <StatCard title="Todo" count={summary?.TODO} loading={loadingSummary} color="bg-status-pending/10 text-status-pending" onClick={() => navigate('/tasks?status=TODO')} />
        <StatCard title="In Progress" count={summary?.IN_PROGRESS} loading={loadingSummary} color="bg-accent/10 text-accent" onClick={() => navigate('/tasks?status=IN_PROGRESS')} />
        <StatCard title="Done" count={summary?.DONE} loading={loadingSummary} color="bg-status-success/10 text-status-success" onClick={() => navigate('/tasks?status=DONE')} />
        <StatCard title="Cancelled" count={summary?.CANCELLED} loading={loadingSummary} color="bg-bg-inactive text-text-muted" onClick={() => navigate('/tasks?status=CANCELLED')} />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Overdue Tasks */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <div className="space-y-1">
              <CardTitle>Overdue Tasks</CardTitle>
              <p className="text-sm text-text-muted">Tasks that need your immediate attention.</p>
            </div>
            <AlertCircle className="w-5 h-5 text-status-destructive" />
          </CardHeader>
          <CardContent>
            {loadingOverdue ? (
              <div className="space-y-3 mt-4">
                {[1, 2].map(i => <div key={i} className="h-16 bg-bg-inactive rounded-md animate-pulse" />)}
              </div>
            ) : overdueTasks?.items.length === 0 ? (
              <div className="text-center py-8 text-sm text-text-muted">
                No overdue tasks. Great job!
              </div>
            ) : (
              <div className="space-y-3 mt-4">
                {overdueTasks?.items.map(task => (
                  <Link key={task.id} to="/tasks" className="block p-3 rounded-md border border-border-subtle hover:bg-bg-inactive transition-colors">
                    <div className="flex items-start justify-between">
                      <div className="flex items-center space-x-3">
                        <CheckSquare className="w-4 h-4 text-text-muted" />
                        <span className="font-medium text-sm">{task.title}</span>
                      </div>
                      <Badge variant="destructive">Overdue</Badge>
                    </div>
                    <div className="mt-2 text-xs text-text-muted pl-7">
                      Due: {task.dueAt ? format(new Date(task.dueAt), 'MMM d, yyyy') : 'Unknown'}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Recent Documents */}
        <Card>
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <div className="space-y-1">
              <CardTitle>Recent Documents</CardTitle>
              <p className="text-sm text-text-muted">Latest uploads and processing status.</p>
            </div>
            <FileText className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            {loadingDocs ? (
              <div className="space-y-3 mt-4">
                {[1, 2, 3].map(i => <div key={i} className="h-16 bg-bg-inactive rounded-md animate-pulse" />)}
              </div>
            ) : recentDocs?.items.length === 0 ? (
              <div className="text-center py-8 text-sm text-text-muted">
                No documents uploaded yet.
              </div>
            ) : (
              <div className="space-y-3 mt-4">
                {recentDocs?.items.map(doc => (
                  <Link key={doc.id} to={`/documents/${doc.id}`} className="block p-3 rounded-md border border-border-subtle hover:bg-bg-inactive transition-colors">
                    <div className="flex items-start justify-between">
                      <div className="flex items-center space-x-3 truncate">
                        <FileText className="w-4 h-4 text-text-muted shrink-0" />
                        <span className="font-medium text-sm truncate">{doc.filename}</span>
                      </div>
                      <Badge variant={
                        doc.status === 'READY' ? 'success' :
                        doc.status === 'FAILED_EXTRACTION' || doc.status === 'FAILED_SUMMARY' ? 'destructive' :
                        'pending'
                      }>
                        {doc.status.replace('_', ' ')}
                      </Badge>
                    </div>
                    {doc.isProcessing && (
                      <div className="mt-2 pl-7 flex items-center text-xs text-text-muted">
                        <Clock className="w-3 h-3 mr-1 animate-spin" />
                        Processing...
                      </div>
                    )}
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Disabled Modules */}
        <Card className="border-dashed border-2 opacity-70 bg-bg-inactive/50 cursor-not-allowed">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <div className="space-y-1">
              <CardTitle className="text-text-muted">Meetings</CardTitle>
              <p className="text-sm text-text-muted">Calendar and meeting summaries.</p>
            </div>
            <Calendar className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            <Badge variant="outline" className="mt-2">Phase 6 Coming Soon</Badge>
          </CardContent>
        </Card>

        <Card className="border-dashed border-2 opacity-70 bg-bg-inactive/50 cursor-not-allowed">
          <CardHeader className="flex flex-row items-center justify-between pb-2">
            <div className="space-y-1">
              <CardTitle className="text-text-muted">AI Assistant</CardTitle>
              <p className="text-sm text-text-muted">Chat with your workspace data.</p>
            </div>
            <Bot className="w-5 h-5 text-text-muted" />
          </CardHeader>
          <CardContent>
            <Badge variant="outline" className="mt-2">Phase 7 Coming Soon</Badge>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function StatCard({ title, count, loading, color, onClick }: { title: string, count?: number, loading: boolean, color: string, onClick: () => void }) {
  return (
    <Card className="cursor-pointer hover:border-accent transition-colors" onClick={onClick}>
      <CardContent className="p-6">
        <p className="text-sm font-medium text-text-muted">{title}</p>
        <div className="mt-2 flex items-center">
          {loading ? (
            <div className="h-8 w-12 bg-bg-inactive rounded animate-pulse" />
          ) : (
            <span className={`text-3xl font-bold ${color.split(' ')[1]}`}>{count || 0}</span>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
