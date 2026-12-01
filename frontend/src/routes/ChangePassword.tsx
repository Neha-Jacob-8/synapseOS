import React, { useState, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { useAuth } from '../auth/AuthProvider';
import { auth } from '../api/endpoints';
import { AppError } from '../api/client';
import { Button } from '../components/ui/Button';
import { Input, Label } from '../components/ui/Input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/Card';
import { AlertCircle } from 'lucide-react';

interface ChangePasswordForm {
  currentPassword?: string;
  newPassword?: string;
}

const BANNED_WORDS = ['password', 'passphrase', 'qwerty', 'letmein', 'welcome', 'changeme', 'synapseos', '123456'];

export default function ChangePassword() {
  const { session, setSession } = useAuth();
  const navigate = useNavigate();
  const [error, setError] = useState<AppError | null>(null);

  const { register, handleSubmit, watch, formState: { errors, isSubmitting } } = useForm<ChangePasswordForm>();

  const newPassword = watch('newPassword', '');

  const rules = useMemo(() => {
    const lengthValid = newPassword.length >= 12 && newPassword.length <= 128;
    const uniqueChars = new Set(newPassword.split('')).size;
    const charsValid = uniqueChars >= 5;
    const noBanned = !BANNED_WORDS.some(word => newPassword.toLowerCase().includes(word));
    
    return {
      lengthValid,
      charsValid,
      noBanned,
      allValid: lengthValid && charsValid && noBanned
    };
  }, [newPassword]);

  const onSubmit = async (data: ChangePasswordForm) => {
    if (!rules.allValid) {
      return;
    }
    setError(null);
    try {
      const newSession = await auth.changePassword({
        currentPassword: data.currentPassword,
        newPassword: data.newPassword,
      });
      setSession(newSession);
      navigate('/dashboard', { replace: true });
    } catch (err: any) {
      if (err instanceof AppError) {
        setError(err);
      } else {
        setError(new AppError({ detail: 'Failed to change password. Please try again.' }));
      }
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-bg-base">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>Change Password</CardTitle>
          <CardDescription>
            {session?.mustChangePassword 
              ? 'Your temporary password has expired. Please choose a new one.'
              : 'Update your account password.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit(onSubmit)} className="space-y-6">
            {error && (
              <div className="p-3 text-sm rounded-md bg-status-destructive/10 text-status-destructive">
                {error.detail}
              </div>
            )}
            
            <div className="p-3 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-200 text-sm rounded-md flex items-start space-x-2">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>Changing your password will sign you out of all other devices immediately.</span>
            </div>

            <div className="space-y-2">
              <Label htmlFor="currentPassword">Current Password</Label>
              <Input
                id="currentPassword"
                type="password"
                {...register('currentPassword', { required: 'Required' })}
                aria-invalid={!!errors.currentPassword}
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="newPassword">New Password</Label>
              <Input
                id="newPassword"
                type="password"
                {...register('newPassword', { required: 'Required' })}
              />
              <div className="mt-2 space-y-1 text-sm">
                <p className={newPassword.length === 0 ? 'text-text-muted' : rules.lengthValid ? 'text-status-success' : 'text-status-destructive'}>
                  • 12 to 128 characters long
                </p>
                <p className={newPassword.length === 0 ? 'text-text-muted' : rules.charsValid ? 'text-status-success' : 'text-status-destructive'}>
                  • At least 5 distinct characters
                </p>
                <p className={newPassword.length === 0 ? 'text-text-muted' : rules.noBanned ? 'text-status-success' : 'text-status-destructive'}>
                  • Must not contain common patterns (password, 123456, etc.)
                </p>
                <p className="text-text-muted text-xs italic mt-2">
                  No uppercase, number, or symbol requirements.
                </p>
              </div>
            </div>

            <Button type="submit" className="w-full" disabled={isSubmitting || !newPassword || !rules.allValid}>
              {isSubmitting ? 'Updating...' : 'Change Password'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
