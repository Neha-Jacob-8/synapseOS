import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { accounts, tasks } from '../api/endpoints';
import type { AppError } from '../api/client';
import { useCapability } from '../auth/AuthProvider';
import { useWorkspace } from '../workspace/useWorkspace';
import { TaskResponse, TaskStatus, TaskPriority } from '../api/types';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Badge } from '../components/ui/Badge';
import { format } from 'date-fns';
import { Search, Plus, MoreVertical, Check, X, Loader2, AlertCircle, CheckSquare } from 'lucide-react';
import { useDebounce } from '../lib/hooks';

export default function Tasks() {
  const queryClient = useQueryClient();
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearch = useDebounce(searchQuery, 300);
  const [statusFilter, setStatusFilter] = useState<TaskStatus | 'ALL'>('ALL');
  
  // Modals state
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [editingTask, setEditingTask] = useState<TaskResponse | null>(null);
  const [reassigning, setReassigning] = useState<TaskResponse | null>(null);
  // Only HR, and only from inside an employee's workspace: the API refuses
  // anything else, so the control is not offered.
  const { elevated } = useWorkspace();
  const canReassign = useCapability('employee_task:reassign') && elevated !== null;

  const { data, isLoading } = useQuery({
    queryKey: ['tasks', 'list', debouncedSearch, statusFilter],
    queryFn: () => tasks.list({ 
      search: debouncedSearch || undefined, 
      status: statusFilter === 'ALL' ? undefined : [statusFilter],
      limit: 100 
    }),
  });

  const toggleStatus = useMutation({
    mutationFn: ({ id, newStatus }: { id: string, newStatus: TaskStatus }) => 
      tasks.setStatus(id, { status: newStatus }),
    onMutate: async ({ id, newStatus }) => {
      await queryClient.cancelQueries({ queryKey: ['tasks', 'list'] });
      const previousTasks = queryClient.getQueryData(['tasks', 'list', debouncedSearch, statusFilter]);
      
      queryClient.setQueryData(['tasks', 'list', debouncedSearch, statusFilter], (old: any) => {
        if (!old) return old;
        return {
          ...old,
          items: old.items.map((t: TaskResponse) => 
            t.id === id ? { ...t, status: newStatus, completedAt: newStatus === 'DONE' ? new Date().toISOString() : null } : t
          )
        };
      });
      return { previousTasks };
    },
    onError: (err, variables, context) => {
      queryClient.setQueryData(['tasks', 'list', debouncedSearch, statusFilter], context?.previousTasks);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
  });

  const deleteTask = useMutation({
    mutationFn: (id: string) => tasks.remove(id),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
    }
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold text-text-base">Tasks</h1>
          <p className="text-sm text-text-muted mt-1">Manage your workspace tasks.</p>
        </div>
        <Button onClick={() => setIsCreateOpen(true)} className="shrink-0">
          <Plus className="w-4 h-4 mr-2" />
          New Task
        </Button>
      </div>

      <div className="flex flex-col sm:flex-row gap-4 items-center bg-bg-surface p-4 rounded-lg border border-border-subtle">
        <div className="relative w-full sm:max-w-xs">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-text-muted" />
          <Input 
            placeholder="Search tasks..." 
            className="pl-9"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
          />
        </div>
        <div className="flex space-x-2 w-full overflow-x-auto pb-2 sm:pb-0">
          {(['ALL', 'TODO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const).map(status => (
            <button
              key={status}
              onClick={() => setStatusFilter(status)}
              className={`px-3 py-1.5 text-sm font-medium rounded-md whitespace-nowrap transition-colors ${
                statusFilter === status 
                  ? 'bg-text-base text-bg-base' 
                  : 'bg-bg-inactive text-text-muted hover:text-text-base'
              }`}
            >
              {status.replace('_', ' ')}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
        {isLoading ? (
          <div className="p-8 flex justify-center">
            <Loader2 className="w-6 h-6 animate-spin text-text-muted" />
          </div>
        ) : data?.items.length === 0 ? (
          <div className="p-12 text-center text-text-muted">
            <CheckSquare className="w-12 h-12 mx-auto mb-4 opacity-20" />
            <p>No tasks found.</p>
          </div>
        ) : (
          <ul className="divide-y divide-border-subtle">
            {data?.items.map(task => (
              <li key={task.id} className={`p-4 flex items-start space-x-4 hover:bg-bg-inactive/50 transition-colors ${task.status === 'DONE' || task.status === 'CANCELLED' ? 'opacity-60' : ''}`}>
                <button
                  className={`mt-0.5 shrink-0 w-5 h-5 rounded-sm border flex items-center justify-center transition-colors ${
                    task.status === 'DONE' 
                      ? 'bg-status-success border-status-success text-white' 
                      : 'border-border-subtle hover:border-accent text-transparent hover:text-accent/30'
                  }`}
                  onClick={() => toggleStatus.mutate({ 
                    id: task.id, 
                    newStatus: task.status === 'DONE' ? 'TODO' : 'DONE' 
                  })}
                  disabled={toggleStatus.isPending && toggleStatus.variables?.id === task.id}
                >
                  <Check className="w-3.5 h-3.5" />
                </button>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center space-x-2">
                    <span className={`font-medium text-sm truncate ${task.status === 'DONE' ? 'line-through' : ''}`}>
                      {task.title}
                    </span>
                    {task.isOverdue && task.status !== 'DONE' && task.status !== 'CANCELLED' && (
                      <Badge variant="destructive">Overdue</Badge>
                    )}
                    {task.priority === 'URGENT' && <Badge variant="destructive">Urgent</Badge>}
                    {task.priority === 'HIGH' && <Badge variant="pending">High</Badge>}
                  </div>
                  {task.description && (
                    <p className="mt-1 text-sm text-text-muted line-clamp-2">{task.description}</p>
                  )}
                  <div className="mt-2 flex items-center space-x-4 text-xs text-text-muted">
                    {task.dueAt && (
                      <span>Due: {format(new Date(task.dueAt), 'MMM d, yyyy')}</span>
                    )}
                    <span>{task.status.replace('_', ' ')}</span>
                  </div>
                </div>
                <div className="flex space-x-2 shrink-0">
                  {canReassign && (
                    <button
                      onClick={() => setReassigning(task)}
                      className="text-text-muted hover:text-text-base px-2 py-1 text-sm font-medium"
                    >
                      Reassign
                    </button>
                  )}
                  <button 
                    onClick={() => setEditingTask(task)}
                    className="text-text-muted hover:text-text-base px-2 py-1 text-sm font-medium"
                  >
                    Edit
                  </button>
                  <button 
                    onClick={() => {
                      if (window.confirm('Are you sure you want to delete this task?')) {
                        deleteTask.mutate(task.id);
                      }
                    }}
                    className="text-text-muted hover:text-status-destructive px-2 py-1 text-sm font-medium"
                  >
                    Delete
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Placeholders for modals, typically you'd extract these to separate components */}
      {(isCreateOpen || editingTask) && (
        <TaskModal 
          task={editingTask} 
          onClose={() => { setIsCreateOpen(false); setEditingTask(null); }} 
        />
      )}
      {reassigning && elevated && (
        <ReassignModal
          task={reassigning}
          fromUserId={elevated.subjectUserId}
          fromName={elevated.subjectName}
          onClose={() => setReassigning(null)}
        />
      )}
    </div>
  );
}

// Minimal TaskModal inline for simplicity
import { useForm } from 'react-hook-form';

function TaskModal({ task, onClose }: { task: TaskResponse | null, onClose: () => void }) {
  const queryClient = useQueryClient();
  const { register, handleSubmit, formState: { isSubmitting, errors } } = useForm({
    defaultValues: {
      title: task?.title || '',
      description: task?.description || '',
      priority: task?.priority || 'MEDIUM',
    }
  });

  const createMutation = useMutation({
    mutationFn: (data: any) => tasks.create(data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      onClose();
    }
  });

  const updateMutation = useMutation({
    mutationFn: (data: any) => tasks.update(task!.id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      onClose();
    }
  });

  const onSubmit = (data: any) => {
    if (task) updateMutation.mutate(data);
    else createMutation.mutate(data);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-bg-surface w-full max-w-md rounded-xl shadow-xl border border-border-subtle p-6">
        <h2 className="text-xl font-bold mb-4">{task ? 'Edit Task' : 'New Task'}</h2>
        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1">Title</label>
            <Input {...register('title', { required: 'Required' })} autoFocus />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Description</label>
            <textarea 
              {...register('description')} 
              className="w-full rounded-md border border-border-subtle bg-bg-surface px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent h-24 resize-none"
            />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1">Priority</label>
            <select 
              {...register('priority')}
              className="w-full rounded-md border border-border-subtle bg-bg-surface px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
            >
              <option value="LOW">Low</option>
              <option value="MEDIUM">Medium</option>
              <option value="HIGH">High</option>
              <option value="URGENT">Urgent</option>
            </select>
          </div>
          <div className="flex justify-end space-x-2 pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={isSubmitting || createMutation.isPending || updateMutation.isPending}>
              Save Task
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

function ReassignModal({
  task,
  fromUserId,
  fromName,
  onClose,
}: {
  task: TaskResponse;
  fromUserId: string;
  fromName: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [assigneeId, setAssigneeId] = useState('');
  const { data: people, isLoading } = useQuery({ queryKey: ['accounts'], queryFn: accounts.list });
  const candidates = (people ?? []).filter(
    (person) => person.role === 'EMPLOYEE' && person.status === 'ACTIVE' && person.id !== fromUserId,
  );

  const reassign = useMutation({
    mutationFn: () => tasks.reassign(task.id, assigneeId),
    onSuccess: () => {
      // The task has left this workspace.
      queryClient.invalidateQueries({ queryKey: ['tasks'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      onClose();
    },
  });

  const problem = reassign.error ? (reassign.error as AppError).detail ?? reassign.error.message : null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-bg-surface w-full max-w-md rounded-xl shadow-xl border border-border-subtle p-6">
        <h2 className="text-xl font-bold mb-1">Reassign task</h2>
        <p className="text-sm text-text-muted mb-4">
          Move “{task.title}” out of {fromName}’s workspace. The move is recorded in the audit log.
        </p>
        <label className="block text-sm font-medium mb-1" htmlFor="assignee">New owner</label>
        <select
          id="assignee"
          value={assigneeId}
          onChange={(e) => setAssigneeId(e.target.value)}
          disabled={isLoading}
          className="w-full rounded-md border border-border-subtle bg-bg-surface px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
        >
          <option value="">{isLoading ? 'Loading…' : 'Choose an employee'}</option>
          {candidates.map((person) => (
            <option key={person.id} value={person.id}>
              {person.displayName} ({person.email})
            </option>
          ))}
        </select>
        {!isLoading && candidates.length === 0 && (
          <p className="mt-2 text-sm text-text-muted">There is no other active employee to give it to.</p>
        )}
        {problem && <p className="mt-2 text-sm text-status-destructive">{problem}</p>}
        <div className="flex justify-end space-x-2 pt-6">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button onClick={() => reassign.mutate()} disabled={!assigneeId || reassign.isPending}>
            {reassign.isPending ? 'Moving…' : 'Reassign'}
          </Button>
        </div>
      </div>
    </div>
  );
}
