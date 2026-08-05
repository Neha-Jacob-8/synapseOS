import React, { useEffect } from 'react';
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

  /**
   * Offer only the roles this caller can actually create.
   *
   * Admin holds `hr_account:manage`; HR holds `employee_account:manage`. They
   * are DISJOINT — Admin cannot create employees and HR cannot create HR — so
   * a hardcoded list is wrong for everyone. It previously listed Employee
   * unconditionally AND defaulted to it, which meant an Admin filling the form
   * and pressing Create got "You may not create EMPLOYEE accounts" every time
   * unless they noticed they had to change a dropdown that should not have
   * offered the option at all.
   */
  const canCreateHR = useCapability('hr_account:manage');
  const canCreateEmployee = useCapability('employee_account:manage');

  const availableRoles = [
    ...(canCreateHR ? [{ value: 'HR' as const, label: 'HR' }] : []),
    ...(canCreateEmployee ? [{ value: 'EMPLOYEE' as const, label: 'Employee' }] : []),
  ];

  const defaultRole = availableRoles[0]?.value ?? 'EMPLOYEE';

  const { register, handleSubmit, formState: { errors }, setError, reset } = useForm<CreateAccountForm>({
    resolver: zodResolver(createAccountSchema),
    defaultValues: { role: defaultRole },
  });

  /**
   * Re-seed the form each time the modal opens. `defaultValues` is only read on
   * first mount, and the dialog now stays mounted permanently (so it can be
   * closed properly rather than unmounted mid-open), which would otherwise
   * leave the previous attempt's values in the fields.
   */
  useEffect(() => {
    if (isOpen) reset({ role: defaultRole });
  }, [isOpen, defaultRole, reset]);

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

        <FormField
          label="Role"
          error={errors.role?.message}
          hint={
            availableRoles.length === 1
              ? `Your role can provision ${availableRoles[0]?.label} accounts only.`
              : undefined
          }
        >
          {/*
            Deliberately NOT `disabled` when there is a single option:
            react-hook-form omits disabled fields from the submitted values, so
            `role` would arrive as undefined and fail validation. One option is
            already unchangeable.
          */}
          <Select {...register('role')}>
            {availableRoles.map((role) => (
              <option key={role.value} value={role.value}>
                {role.label}
              </option>
            ))}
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
