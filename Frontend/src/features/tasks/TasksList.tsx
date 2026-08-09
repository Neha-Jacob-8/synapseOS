import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, ListTodo, Plus, Search } from 'lucide-react';
import { tasksApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { Badge, Card, Select, Skeleton } from '../../components/ui/Misc';
import { ConfirmDialog } from '../../components/ui/Modal';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/DropdownMenu';
import { useToast } from '../../components/ui/Toast';
import { formatDate } from '../../lib/utils';
import { TaskFormModal } from './TaskFormModal';
import { MoreHorizontal } from 'lucide-react';
import type { TaskPriority, TaskResponse, TaskStatus } from '../../api/types';

const STATUS_LABEL: Record<TaskStatus, string> = {
  TODO: 'To do',
  IN_PROGRESS: 'In progress',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
};

const PRIORITY_VARIANT: Record<TaskPriority, 'default' | 'success' | 'warning' | 'danger'> = {
  LOW: 'default',
  MEDIUM: 'default',
  HIGH: 'warning',
  URGENT: 'danger',
};

/**
 * Legal next states, mirroring the server's transition table. The server is
 * still the authority — this only avoids offering a menu item that would 409.
 */
const NEXT_STATUSES: Record<TaskStatus, TaskStatus[]> = {
  TODO: ['IN_PROGRESS', 'DONE', 'CANCELLED'],
  IN_PROGRESS: ['TODO', 'DONE', 'CANCELLED'],
  DONE: ['TODO', 'IN_PROGRESS'],
  CANCELLED: ['TODO'],
};

export function TasksList() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | TaskStatus | 'OVERDUE'>('ALL');
  const [sortBy, setSortBy] = useState<'createdAt' | 'dueAt' | 'priority' | 'title'>('createdAt');
  const [editing, setEditing] = useState<TaskResponse | undefined>(undefined);
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<TaskResponse | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const query = {
    ...(statusFilter === 'ALL' || statusFilter === 'OVERDUE' ? {} : { status: [statusFilter] }),
    ...(statusFilter === 'OVERDUE' ? { overdueOnly: true } : {}),
    ...(search.trim() ? { search: search.trim() } : {}),
    sortBy,
    direction: sortBy === 'title' ? ('asc' as const) : ('desc' as const),
    limit: 50,
  };

  // The query key carries the filters, so TanStack caches each view separately
  // and a filter change is not mistaken for a refetch of the same data.
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['tasks', query],
    queryFn: () => tasksApi.list(query),
  });

  const { data: summary } = useQuery({
    queryKey: ['tasks', 'summary'],
    queryFn: () => tasksApi.summary(),
  });

  const onMutationError = (mutationError: unknown) => {
    if (mutationError instanceof ApiError) {
      toast({ message: mutationError.detail, type: 'error', requestId: mutationError.requestId });
    }
  };

  const statusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: TaskStatus }) =>
      tasksApi.setStatus(id, status),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['tasks'] }),
    onError: onMutationError,
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => tasksApi.remove(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      toast({ message: 'Task deleted.', type: 'success' });
      setConfirmDelete(null);
    },
    onError: (mutationError) => {
      onMutationError(mutationError);
      setConfirmDelete(null);
    },
  });

  const openCreate = () => {
    setEditing(undefined);
    setIsFormOpen(true);
  };

  const openEdit = (task: TaskResponse) => {
    setEditing(task);
    setIsFormOpen(true);
  };

  const tasks = data?.items ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Tasks</h1>
          <p className="text-sm text-text-secondary">
            {summary
              ? `${summary.TODO + summary.IN_PROGRESS} open · ${summary.DONE} done`
              : 'Track and manage your work.'}
          </p>
        </div>
        <Button onClick={openCreate} className="shrink-0">
          <Plus size={16} className="mr-2" /> New task
        </Button>
      </div>

      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" size={16} />
          <Input
            placeholder="Search tasks..."
            className="pl-9"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <Select
          className="w-full sm:w-44"
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as typeof statusFilter)}
          aria-label="Filter by status"
        >
          <option value="ALL">All tasks</option>
          <option value="TODO">To do</option>
          <option value="IN_PROGRESS">In progress</option>
          <option value="DONE">Done</option>
          <option value="CANCELLED">Cancelled</option>
          <option value="OVERDUE">Overdue</option>
        </Select>
        <Select
          className="w-full sm:w-44"
          value={sortBy}
          onChange={(event) => setSortBy(event.target.value as typeof sortBy)}
          aria-label="Sort by"
        >
          <option value="createdAt">Newest first</option>
          <option value="dueAt">Due date</option>
          <option value="priority">Priority</option>
          <option value="title">Title</option>
        </Select>
      </div>

      {isLoading ? (
        <div className="space-y-3">
          {Array.from({ length: 4 }).map((_, index) => (
            <Card key={index} className="p-4">
              <Skeleton className="h-5 w-1/3 mb-3" />
              <Skeleton className="h-4 w-1/2" />
            </Card>
          ))}
        </div>
      ) : isError ? (
        <Card className="p-8 text-center space-y-3">
          <p className="text-danger-text">Could not load tasks.</p>
          {error instanceof ApiError && (
            <p className="text-xs font-mono text-text-muted">Ref: {error.requestId}</p>
          )}
          <Button
            variant="secondary"
            onClick={() => void queryClient.invalidateQueries({ queryKey: ['tasks'] })}
          >
            Retry
          </Button>
        </Card>
      ) : tasks.length === 0 ? (
        <Card className="p-12 text-center">
          <ListTodo className="mx-auto mb-3 text-text-muted" size={28} />
          <p className="font-medium">
            {search || statusFilter !== 'ALL' ? 'No tasks match those filters' : 'No tasks yet'}
          </p>
          <p className="text-sm text-text-secondary mt-1 mb-4">
            {search || statusFilter !== 'ALL'
              ? 'Try clearing the search or choosing a different status.'
              : 'Create your first task to start tracking work.'}
          </p>
          {!search && statusFilter === 'ALL' && <Button onClick={openCreate}>New task</Button>}
        </Card>
      ) : (
        <div className="space-y-2">
          {tasks.map((task) => (
            <Card key={task.id} className="p-4 flex items-start gap-4">
              <button
                type="button"
                onClick={() =>
                  statusMutation.mutate({
                    id: task.id,
                    status: task.status === 'DONE' ? 'TODO' : 'DONE',
                  })
                }
                aria-label={task.status === 'DONE' ? 'Reopen task' : 'Mark task done'}
                className={
                  'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ' +
                  (task.status === 'DONE'
                    ? 'bg-accent border-accent text-white'
                    : 'hover:border-accent')
                }
              >
                {task.status === 'DONE' && <Check size={14} />}
              </button>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={
                      'font-medium ' +
                      (task.status === 'DONE' || task.status === 'CANCELLED'
                        ? 'line-through text-text-muted'
                        : '')
                    }
                  >
                    {task.title}
                  </span>
                  {task.priority !== 'MEDIUM' && task.priority !== 'LOW' && (
                    <Badge variant={PRIORITY_VARIANT[task.priority]}>
                      {task.priority.charAt(0) + task.priority.slice(1).toLowerCase()}
                    </Badge>
                  )}
                  {task.isOverdue && <Badge variant="danger">Overdue</Badge>}
                </div>

                {task.description && (
                  <p className="text-sm text-text-secondary mt-1 line-clamp-2">
                    {task.description}
                  </p>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-3 text-xs text-text-muted">
                  <span>{STATUS_LABEL[task.status]}</span>
                  {task.dueAt && <span>Due {formatDate(task.dueAt)}</span>}
                  {task.createdFromActionItemId && <span>From a meeting</span>}
                </div>
              </div>

              <DropdownMenu>
                <DropdownMenuTrigger
                  onClick={() => setOpenMenuId(openMenuId === task.id ? null : task.id)}
                  label={`Actions for ${task.title}`}
                >
                  <MoreHorizontal size={16} />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  isOpen={openMenuId === task.id}
                  onClose={() => setOpenMenuId(null)}
                >
                  <DropdownMenuItem
                    onClick={() => {
                      setOpenMenuId(null);
                      openEdit(task);
                    }}
                  >
                    Edit
                  </DropdownMenuItem>
                  {NEXT_STATUSES[task.status].map((status) => (
                    <DropdownMenuItem
                      key={status}
                      onClick={() => {
                        setOpenMenuId(null);
                        statusMutation.mutate({ id: task.id, status });
                      }}
                    >
                      Move to {STATUS_LABEL[status]}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuItem
                    isDestructive
                    onClick={() => {
                      setOpenMenuId(null);
                      setConfirmDelete(task);
                    }}
                  >
                    Delete
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </Card>
          ))}

          {data !== undefined && data.total > tasks.length && (
            <p className="text-center text-sm text-text-muted pt-2">
              Showing {tasks.length} of {data.total}. Narrow the filters to see the rest.
            </p>
          )}
        </div>
      )}

      <TaskFormModal
        isOpen={isFormOpen}
        onClose={() => setIsFormOpen(false)}
        task={editing}
      />

      <ConfirmDialog
        isOpen={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        onConfirm={() => confirmDelete && deleteMutation.mutate(confirmDelete.id)}
        title="Delete task"
        description={`"${confirmDelete?.title ?? ''}" will be permanently deleted. This cannot be undone.`}
        confirmText="Delete"
        isDestructive
        isLoading={deleteMutation.isPending}
      />
    </div>
  );
}
