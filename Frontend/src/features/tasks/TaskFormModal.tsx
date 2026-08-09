import React, { useEffect } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Modal } from '../../components/ui/Modal';
import { Button } from '../../components/ui/Button';
import { Input, FormField } from '../../components/ui/Input';
import { Select } from '../../components/ui/Misc';
import { tasksApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { useToast } from '../../components/ui/Toast';
import { TASK_PRIORITIES, type TaskResponse } from '../../api/types';

const taskSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(200),
  description: z.string().max(10_000).optional(),
  priority: z.enum(TASK_PRIORITIES),
  // `datetime-local` gives 'YYYY-MM-DDTHH:mm' with no zone.
  dueAt: z.string().optional(),
});

type TaskForm = z.infer<typeof taskSchema>;

/**
 * Create and edit share one form: the fields are identical, and two components
 * would drift the moment a field is added to one of them.
 */
export function TaskFormModal({
  isOpen,
  onClose,
  task,
  subjectUserId,
}: {
  isOpen: boolean;
  onClose: () => void;
  /** Present when editing; absent when creating. */
  task?: TaskResponse | undefined;
  /** Set when HR is working inside an employee's workspace. */
  subjectUserId?: string | undefined;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const isEditing = task !== undefined;

  const {
    register,
    handleSubmit,
    formState: { errors },
    setError,
    reset,
  } = useForm<TaskForm>({ resolver: zodResolver(taskSchema) });

  // Re-seed on open. The dialog stays mounted so it can be closed rather than
  // unmounted mid-open, which means stale values would otherwise persist.
  useEffect(() => {
    if (!isOpen) return;
    reset({
      title: task?.title ?? '',
      description: task?.description ?? '',
      priority: task?.priority ?? 'MEDIUM',
      dueAt: toLocalInput(task?.dueAt ?? null),
    });
  }, [isOpen, task, reset]);

  const mutation = useMutation({
    mutationFn: (data: TaskForm) => {
      const payload = {
        title: data.title,
        description: data.description?.trim() ? data.description : null,
        priority: data.priority,
        // The input is local time with no zone; the API wants an instant.
        dueAt: data.dueAt ? new Date(data.dueAt).toISOString() : null,
      };
      return isEditing
        ? tasksApi.update(task.id, payload)
        : tasksApi.create(payload, subjectUserId);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      toast({ message: isEditing ? 'Task updated.' : 'Task created.', type: 'success' });
      onClose();
    },
    onError: (error: unknown) => {
      if (error instanceof ApiError) {
        if (error.code.startsWith('tasks.title')) {
          setError('title', { message: error.detail });
          return;
        }
        toast({ message: error.detail, type: 'error', requestId: error.requestId });
      }
    },
  });

  return (
    <Modal isOpen={isOpen} onClose={onClose} title={isEditing ? 'Edit task' : 'New task'}>
      <form
        onSubmit={handleSubmit((data) => mutation.mutate(data))}
        className="space-y-4 py-2"
        noValidate
      >
        <FormField label="Title" error={errors.title?.message}>
          <Input
            type="text"
            placeholder="Draft the Q3 handover note"
            error={!!errors.title}
            {...register('title')}
          />
        </FormField>

        <FormField label="Description" error={errors.description?.message}>
          <textarea
            rows={4}
            className="flex w-full rounded-md border bg-transparent px-3 py-2 text-sm placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2"
            placeholder="Optional detail"
            {...register('description')}
          />
        </FormField>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField label="Priority" error={errors.priority?.message}>
            <Select {...register('priority')}>
              {TASK_PRIORITIES.map((priority) => (
                <option key={priority} value={priority}>
                  {priority.charAt(0) + priority.slice(1).toLowerCase()}
                </option>
              ))}
            </Select>
          </FormField>

          <FormField
            label="Due"
            error={errors.dueAt?.message}
            hint="Optional. A past date is allowed."
          >
            <Input type="datetime-local" {...register('dueAt')} />
          </FormField>
        </div>

        <div className="flex justify-end gap-3 pt-4 border-t mt-6">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" isLoading={mutation.isPending}>
            {isEditing ? 'Save changes' : 'Create task'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * ISO instant → the `YYYY-MM-DDTHH:mm` a `datetime-local` input needs, in the
 * viewer's own timezone. Slicing the ISO string instead would silently show UTC
 * and shift every due date for anyone not on it.
 */
const toLocalInput = (iso: string | null): string => {
  if (iso === null) return '';
  const date = new Date(iso);
  const offsetMs = date.getTimezoneOffset() * 60 * 1000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
};
