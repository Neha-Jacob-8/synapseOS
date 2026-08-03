import React, { useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { zodResolver } from '@hookform/resolvers/zod';
import { useNavigate, useLocation } from 'react-router-dom';
import { Button } from '../../components/ui/Button';
import { Input, FormField } from '../../components/ui/Input';
import { Card } from '../../components/ui/Misc';
import { useAuth } from '../../auth/AuthProvider';
import { authApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';

const loginSchema = z.object({
  email: z.string().min(1, 'Email is required').email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
});

type LoginForm = z.infer<typeof loginSchema>;

export function Login() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [globalError, setGlobalError] = useState('');

  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm<LoginForm>({
    resolver: zodResolver(loginSchema)
  });

  const onSubmit = async (data: LoginForm) => {
    try {
      setGlobalError('');
      const session = await authApi.login(data);
      login(session);
      
      if (session.mustChangePassword) {
        navigate('/change-password', { replace: true });
      } else {
        const from = location.state?.from?.pathname || '/dashboard';
        navigate(from, { replace: true });
      }
    } catch (err: any) {
      if (err instanceof ApiError && err.code === 'auth.invalid_credentials') {
        setGlobalError('Invalid email or password.');
      } else {
        setGlobalError('An unexpected error occurred. Please try again later.');
      }
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg-primary px-4">
      <Card className="w-full max-w-sm p-6 sm:p-8">
        <div className="mb-8 text-center">
          <h1 className="text-2xl font-bold tracking-tight">SynapseOS</h1>
          <p className="text-sm text-text-secondary mt-1">Sign in to your workspace</p>
        </div>

        <form onSubmit={handleSubmit(onSubmit)} className="space-y-4" noValidate>
          {globalError && (
            <div className="rounded-md bg-color-danger-bg p-3 text-sm text-color-danger-text" role="alert">
              {globalError}
            </div>
          )}

          <FormField label="Email" error={errors.email?.message}>
            <Input 
              type="email" 
              placeholder="name@example.com"
              autoComplete="username"
              error={!!errors.email}
              {...register('email')} 
            />
          </FormField>

          <FormField label="Password" error={errors.password?.message}>
            <Input 
              type="password"
              autoComplete="current-password"
              error={!!errors.password}
              {...register('password')} 
            />
          </FormField>

          <Button type="submit" className="w-full mt-2" isLoading={isSubmitting}>
            Sign in
          </Button>
        </form>
      </Card>
    </div>
  );
}
