import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthProvider';
import { auth } from '../api/endpoints';
import { Button } from '../components/ui/Button';
import { Badge } from '../components/ui/Badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/Card';
import { User, LogOut, Shield, Key } from 'lucide-react';

export default function Profile() {
  const { session, logout } = useAuth();
  const navigate = useNavigate();

  const handleSignOutEverywhere = async () => {
    if (window.confirm('Are you sure you want to sign out of all devices?')) {
      try {
        await auth.logout({ everywhere: true });
        logout();
      } catch (err) {
        console.error('Failed to sign out everywhere', err);
      }
    }
  };

  if (!session?.user) return null;

  const { user } = session;

  return (
    <div className="max-w-3xl mx-auto space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-text-base">Profile settings</h1>
        <p className="text-sm text-text-muted mt-1">Manage your account and preferences.</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center">
            <User className="w-5 h-5 mr-2" />
            Account Details
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-b border-border-subtle pb-4">
            <div className="text-sm font-medium text-text-muted">Name</div>
            <div className="sm:col-span-2 text-sm text-text-base">{user.displayName}</div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-b border-border-subtle pb-4">
            <div className="text-sm font-medium text-text-muted">Email</div>
            <div className="sm:col-span-2 text-sm text-text-base">{user.email}</div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-b border-border-subtle pb-4">
            <div className="text-sm font-medium text-text-muted">Role</div>
            <div className="sm:col-span-2 text-sm text-text-base flex items-center">
              <span className="font-mono bg-bg-inactive px-2 py-0.5 rounded text-xs">{user.role}</span>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="text-sm font-medium text-text-muted">Capabilities</div>
            <div className="sm:col-span-2 flex flex-wrap gap-2">
              {user.capabilities?.length > 0 ? (
                user.capabilities.map(cap => (
                  <Badge key={cap} variant="outline">
                    <Shield className="w-3 h-3 mr-1 text-text-muted" />
                    {cap.replace(/_/g, ' ')}
                  </Badge>
                ))
              ) : (
                <span className="text-sm text-text-muted">No additional capabilities</span>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Security</CardTitle>
          <CardDescription>Manage your password and active sessions.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center p-4 border border-border-subtle rounded-lg">
            <div>
              <div className="font-medium text-text-base">Password</div>
              <div className="text-sm text-text-muted mt-1">Change your account password.</div>
            </div>
            <Button variant="secondary" className="mt-4 sm:mt-0" onClick={() => navigate('/change-password')}>
              <Key className="w-4 h-4 mr-2" />
              Change Password
            </Button>
          </div>

          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center p-4 border border-status-destructive/20 bg-status-destructive/5 rounded-lg">
            <div>
              <div className="font-medium text-status-destructive">Sign out everywhere</div>
              <div className="text-sm text-text-muted mt-1">End all active sessions on every device.</div>
            </div>
            <Button variant="destructive" className="mt-4 sm:mt-0" onClick={handleSignOutEverywhere}>
              <LogOut className="w-4 h-4 mr-2" />
              Sign out all devices
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
