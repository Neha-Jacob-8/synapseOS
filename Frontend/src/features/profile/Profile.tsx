import React, { useState } from 'react';
import { useAuth } from '../../auth/AuthProvider';
import { Card, Badge } from '../../components/ui/Misc';
import { Button } from '../../components/ui/Button';
import { ConfirmDialog } from '../../components/ui/Modal';
import { authApi } from '../../api/endpoints';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useToast } from '../../components/ui/Toast';

export function Profile() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const { toast } = useToast();
  const [isSignoutOpen, setIsSignoutOpen] = useState(false);

  const signoutMutation = useMutation({
    mutationFn: () => authApi.logout({ everywhere: true }),
    onSuccess: () => {
      logout();
      navigate('/login');
    },
    onError: () => {
      toast({ message: 'Failed to sign out. Local session cleared.', type: 'error' });
      logout();
      navigate('/login');
    }
  });

  if (!user) return null;

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Your Profile</h1>
        <p className="text-sm text-text-secondary">Manage your personal settings and active sessions.</p>
      </div>

      <Card className="p-6 space-y-6">
        <div>
          <h3 className="text-sm font-medium text-text-secondary uppercase tracking-wider mb-3">Account Details</h3>
          <dl className="grid grid-cols-1 gap-y-4 sm:grid-cols-2">
            <div>
              <dt className="text-sm text-text-muted">Display Name</dt>
              <dd className="text-base font-medium mt-1">{user.displayName}</dd>
            </div>
            <div>
              <dt className="text-sm text-text-muted">Email Address</dt>
              <dd className="text-base font-medium mt-1">{user.email}</dd>
            </div>
            <div>
              <dt className="text-sm text-text-muted">Role</dt>
              <dd className="text-base font-medium mt-1">
                <Badge>{user.role}</Badge>
              </dd>
            </div>
            <div>
              <dt className="text-sm text-text-muted">Status</dt>
              <dd className="text-base font-medium mt-1">
                <Badge variant={user.status === 'ACTIVE' ? 'success' : 'warning'}>{user.status}</Badge>
              </dd>
            </div>
          </dl>
        </div>

        <div className="pt-6 border-t">
          <h3 className="text-sm font-medium text-text-secondary uppercase tracking-wider mb-3">Capabilities</h3>
          {user.capabilities.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {user.capabilities.map((cap) => (
                <span key={cap} className="inline-flex items-center rounded-md bg-bg-secondary px-2 py-1 text-xs font-medium text-text-secondary ring-1 ring-inset ring-border-color font-mono">
                  {cap}
                </span>
              ))}
            </div>
          ) : (
            <p className="text-sm text-text-muted italic">No specific capabilities assigned.</p>
          )}
        </div>

        <div className="pt-6 border-t flex flex-col sm:flex-row gap-4">
          <Button onClick={() => navigate('/change-password')} variant="secondary">
            Change Password
          </Button>
          <Button onClick={() => setIsSignoutOpen(true)} variant="destructive">
            Sign out of all devices
          </Button>
        </div>
      </Card>

      <ConfirmDialog
        isOpen={isSignoutOpen}
        onClose={() => setIsSignoutOpen(false)}
        onConfirm={() => signoutMutation.mutate()}
        title="Sign Out Everywhere"
        description="This will end every active session you have on all browsers and devices immediately."
        confirmText="Sign Out Everywhere"
        isDestructive
        isLoading={signoutMutation.isPending}
      />
    </div>
  );
}
