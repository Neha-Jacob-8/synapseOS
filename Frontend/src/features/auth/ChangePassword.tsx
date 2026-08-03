import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useNavigate } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Input, FormField } from '../../components/ui/Input';
import { Card } from '../../components/ui/Misc';
import { useAuth } from '../../auth/AuthProvider';
import { authApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import { useToast } from '../../components/ui/Toast';

const commonWords = ['password', 'passphrase', 'qwerty', 'letmein', 'welcome', 'changeme', 'synapseos', '123456'];

const passwordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string()
    .min(12, 'Must be at least 12 characters')
    .max(128, 'Must be at most 128 characters')
    .refine(val => new Set(val.split('')).size >= 5, 'Must contain at least 5 distinct characters')
    .refine(val => !commonWords.some(w => val.toLowerCase().includes(w)), 'Contains a common forbidden word'),
  confirmPassword: z.string().min(1, 'Please confirm your new password')
}).refine(data => data.newPassword === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"]
});

type PasswordForm = z.infer<typeof passwordSchema>;

export function ChangePassword() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const { toast } = useToast();
  
  const { register, handleSubmit, formState: { errors, isSubmitting }, setError, watch } = useForm<PasswordForm>({
    resolver: zodResolver(passwordSchema)
  });

  const onSubmit = async (data: PasswordForm) => {
    try {
      const session = await authApi.changePassword({
        currentPassword: data.currentPassword,
        newPassword: data.newPassword
      });
      login(session);
      toast({ message: 'Password changed successfully.', type: 'success' });
      navigate('/dashboard', { replace: true });
    } catch (err: any) {
      if (err instanceof ApiError) {
        if (err.code === 'identity.invalid_current_password') {
          setError('currentPassword', { message: 'Incorrect current password' });
        } else if (err.code === 'identity.password_too_short') {
          setError('newPassword', { message: 'Must be at least 12 characters' });
        } else if (err.code === 'identity.password_too_common') {
          setError('newPassword', { message: 'Password is too common' });
        } else if (err.code === 'identity.password_too_uniform') {
          setError('newPassword', { message: 'Must contain at least 5 distinct characters' });
        } else if (err.code === 'identity.password_unchanged') {
          setError('newPassword', { message: 'New password must be different from current' });
        } else {
          toast({ message: err.detail, type: 'error', requestId: err.requestId });
        }
      }
    }
  };

  return (
    <div className="flex min-h-[80vh] items-center justify-center py-12 px-4">
      <Card className="w-full max-w-md p-6 sm:p-8">
        <div className="mb-6">
          <h1 className="text-xl font-semibold">Change Password</h1>
          <p className="text-sm text-text-secondary mt-2">
            Please choose a strong password. You will be signed out of all other devices.
          </p>
        </div>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-5" noValidate>
          <FormField label="Current Password" error={errors.currentPassword?.message}>
            <Input 
              type="password"
              autoComplete="current-password"
              error={!!errors.currentPassword}
              {...register('currentPassword')} 
            />
          </FormField>

          <FormField 
            label="New Password" 
            error={errors.newPassword?.message}
            hint="Length over complexity. No uppercase, digit, or symbol requirements."
          >
            <Input 
              type="password"
              autoComplete="new-password"
              error={!!errors.newPassword}
              {...register('newPassword')} 
            />
          </FormField>

          <FormField label="Confirm New Password" error={errors.confirmPassword?.message}>
            <Input 
              type="password"
              autoComplete="new-password"
              error={!!errors.confirmPassword}
              {...register('confirmPassword')} 
            />
          </FormField>

          <Button type="submit" className="w-full mt-4" isLoading={isSubmitting}>
            Update password
          </Button>
        </form>
      </Card>
    </div>
  );
}
