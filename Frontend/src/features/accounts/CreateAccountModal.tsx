import React from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Modal } from '../../components/ui/Modal';
import { Button } from '../../components/ui/Button';
import { Input, FormField } from '../../components/ui/Input';
import { Select } from '../../components/ui/Misc';
import { accountsApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { useToast } from '../../components/ui/Toast';
import { useCapability } from '../../auth/AuthProvider';

const createAccountSchema = z.object({
  email: z.string().min(1, 'Email is required').email('Invalid email address'),
  displayName: z.string().min(1, 'Display name is required').max(120),
  role: z.enum(['HR', 'EMPLOYEE']),
});

type CreateAccountForm = z.infer<typeof createAccountSchema>;

export function CreateAccountModal({ 
  isOpen, 
  onClose,
  onSuccess
}: { 
  isOpen: boolean; 
  onClose: () => void;
  onSuccess: (data: { password?: string, expiresAt: string }) => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const canCreateHR = useCapability('hr_account:manage');

  const { register, handleSubmit, formState: { errors }, setError, reset } = useForm<CreateAccountForm>({
    resolver: zodResolver(createAccountSchema),
    defaultValues: {
      role: 'EMPLOYEE'
    }
  });

  const createMutation = useMutation({
    mutationFn: accountsApi.create,
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
      reset();
      onSuccess({ password: data.temporaryPassword, expiresAt: data.expiresAt });
    },
    onError: (err: any) => {
      if (err instanceof ApiError) {
        if (err.code === 'identity.email_taken') {
          setError('email', { message: 'This email is already registered' });
        } else {
          toast({ message: err.detail, type: 'error', requestId: err.requestId });
        }
      }
    }
  });

  const onSubmit = (data: CreateAccountForm) => {
    createMutation.mutate(data);
  };

  const handleClose = () => {
    reset();
    onClose();
  };

  return (
    <Modal isOpen={isOpen} onClose={handleClose} title="Provision New Account">
      <form onSubmit={handleSubmit(onSubmit)} className="space-y-4 py-2" noValidate>
        <FormField label="Email" error={errors.email?.message}>
          <Input 
            type="email" 
            placeholder="name@example.com"
            error={!!errors.email}
            {...register('email')} 
          />
        </FormField>

        <FormField label="Display Name" error={errors.displayName?.message}>
          <Input 
            type="text"
            error={!!errors.displayName}
            {...register('displayName')} 
          />
        </FormField>

        <FormField label="Role" error={errors.role?.message}>
          <Select {...register('role')}>
            <option value="EMPLOYEE">Employee</option>
            {canCreateHR && <option value="HR">HR</option>}
          </Select>
        </FormField>

        <div className="flex justify-end gap-3 pt-4 border-t mt-6">
          <Button type="button" variant="secondary" onClick={handleClose}>
            Cancel
          </Button>
          <Button type="submit" isLoading={createMutation.isPending}>
            Create Account
          </Button>
        </div>
      </form>
    </Modal>
  );
}
