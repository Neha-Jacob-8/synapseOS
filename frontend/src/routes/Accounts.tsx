import React, { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { accounts } from '../api/endpoints';
import { useAuth, useCapability } from '../auth/AuthProvider';
import { AccountResponse, TemporaryCredentialResponse } from '../api/types';
import { Button } from '../components/ui/Button';
import { Input } from '../components/ui/Input';
import { Badge } from '../components/ui/Badge';
import { Card, CardContent } from '../components/ui/Card';
import { format } from 'date-fns';
import { Plus, MoreVertical, ShieldAlert, Key, Ban, CheckCircle, Copy, Eye } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useWorkspace } from '../workspace/useWorkspace';

export default function Accounts() {
  const queryClient = useQueryClient();
  const { session } = useAuth();
  const navigate = useNavigate();
  const { enter: enterWorkspace } = useWorkspace();
  const canReadWorkspaces = useCapability('employee_workspace:read');
  
  const canManageHR = useCapability('hr_account:manage');
  const canManageEmployee = useCapability('employee_account:manage');

  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [tempCreds, setTempCreds] = useState<TemporaryCredentialResponse | null>(null);
  
  // Row action state
  const [actionMenuOpenId, setActionMenuOpenId] = useState<string | null>(null);

  const { data: accountsList, isLoading } = useQuery({
    queryKey: ['accounts'],
    queryFn: () => accounts.list(),
  });

  const activateMutation = useMutation({
    mutationFn: (id: string) => accounts.activate(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['accounts'] }),
  });

  const deactivateMutation = useMutation({
    mutationFn: (id: string) => accounts.deactivate(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['accounts'] }),
  });

  const resetMutation = useMutation({
    mutationFn: (id: string) => accounts.reset(id),
    onSuccess: (res) => {
      setTempCreds(res);
      setActionMenuOpenId(null);
    },
  });

  return (
    <div className="space-y-6 relative">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-2xl font-bold text-text-base">Accounts</h1>
          <p className="text-sm text-text-muted mt-1">Manage accounts and access.</p>
        </div>
        <Button onClick={() => setIsCreateOpen(true)}>
          <Plus className="w-4 h-4 mr-2" />
          New Account
        </Button>
      </div>

      <div className="bg-bg-surface border border-border-subtle rounded-lg overflow-hidden">
        {isLoading ? (
          <div className="p-8 text-center text-text-muted">Loading accounts...</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm whitespace-nowrap">
              <thead className="bg-bg-inactive text-text-muted border-b border-border-subtle uppercase text-[10px] tracking-wider font-semibold">
                <tr>
                  <th className="px-6 py-3">Name</th>
                  <th className="px-6 py-3">Role</th>
                  <th className="px-6 py-3">Status</th>
                  <th className="px-6 py-3">Created</th>
                  <th className="px-6 py-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {accountsList?.map((acc) => (
                  <tr key={acc.id} className="hover:bg-bg-inactive/50 transition-colors">
                    <td className="px-6 py-4">
                      <div className="font-medium text-text-base">{acc.displayName}</div>
                      <div className="text-text-muted">{acc.email}</div>
                    </td>
                    <td className="px-6 py-4">
                      <span className="font-mono text-xs">{acc.role}</span>
                    </td>
                    <td className="px-6 py-4">
                      <Badge variant={acc.status === 'ACTIVE' ? 'success' : acc.status === 'DEACTIVATED' ? 'destructive' : 'pending'}>
                        {acc.status}
                      </Badge>
                    </td>
                    <td className="px-6 py-4 tabular-nums text-text-muted">
                      {format(new Date(acc.createdAt), 'MMM d, yyyy')}
                    </td>
                    <td className="px-6 py-4 text-right relative">
                      <button 
                        onClick={() => setActionMenuOpenId(actionMenuOpenId === acc.id ? null : acc.id)}
                        className="p-1 text-text-muted hover:text-text-base rounded"
                      >
                        <MoreVertical className="w-4 h-4" />
                      </button>

                      {actionMenuOpenId === acc.id && (
                        <>
                          <div className="fixed inset-0 z-10" onClick={() => setActionMenuOpenId(null)} />
                          <div className="absolute right-8 top-8 z-20 w-48 bg-bg-surface rounded-md shadow-lg border border-border-subtle overflow-hidden">
                            <div className="py-1">
                              {acc.status === 'DEACTIVATED' ? (
                                <button
                                  className="flex items-center w-full px-4 py-2 text-sm text-text-base hover:bg-bg-inactive"
                                  onClick={() => { activateMutation.mutate(acc.id); setActionMenuOpenId(null); }}
                                >
                                  <CheckCircle className="w-4 h-4 mr-2" /> Activate
                                </button>
                              ) : (
                                acc.id !== session?.user?.id && (
                                  <button
                                    className="flex items-center w-full px-4 py-2 text-sm text-status-destructive hover:bg-status-destructive/10"
                                    onClick={() => {
                                      if (window.confirm(`Deactivate ${acc.displayName}? They will be signed out immediately.`)) {
                                        deactivateMutation.mutate(acc.id);
                                      }
                                      setActionMenuOpenId(null);
                                    }}
                                  >
                                    <Ban className="w-4 h-4 mr-2" /> Deactivate
                                  </button>
                                )
                              )}
                              {canReadWorkspaces && acc.role === 'EMPLOYEE' && acc.status === 'ACTIVE' && (
                                <button
                                  className="flex items-center w-full px-4 py-2 text-sm text-text-base hover:bg-bg-inactive"
                                  onClick={() => {
                                    setActionMenuOpenId(null);
                                    // Elevated access is audited with its reason; there is no
                                    // way in without one.
                                    const reason = window.prompt(
                                      `Why do you need to open ${acc.displayName}'s workspace? This is recorded in the audit log.`,
                                    )?.trim();
                                    if (!reason) return;
                                    enterWorkspace({ subjectUserId: acc.id, subjectName: acc.displayName, justification: reason.slice(0, 500) });
                                    navigate('/dashboard');
                                  }}
                                >
                                  <Eye className="w-4 h-4 mr-2" /> Open workspace
                                </button>
                              )}
                              <button
                                className="flex items-center w-full px-4 py-2 text-sm text-text-base hover:bg-bg-inactive"
                                onClick={() => {
                                  if (window.confirm(`Reset password for ${acc.displayName}? All their sessions will end.`)) {
                                    resetMutation.mutate(acc.id);
                                  } else {
                                    setActionMenuOpenId(null);
                                  }
                                }}
                              >
                                <Key className="w-4 h-4 mr-2" /> Reset Password
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {isCreateOpen && (
        <CreateAccountModal 
          canManageHR={canManageHR} 
          canManageEmployee={canManageEmployee} 
          onClose={() => setIsCreateOpen(false)} 
          onCreated={(creds) => {
            setTempCreds(creds);
            setIsCreateOpen(false);
          }}
        />
      )}

      {tempCreds && (
        <TempCredsModal creds={tempCreds} onClose={() => setTempCreds(null)} />
      )}
    </div>
  );
}

function CreateAccountModal({ canManageHR, canManageEmployee, onClose, onCreated }: any) {
  const queryClient = useQueryClient();
  const { register, handleSubmit, formState: { errors, isSubmitting } } = useForm();

  const createMutation = useMutation({
    mutationFn: (data: any) => accounts.create(data),
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
      onCreated(res);
    },
    onError: (err: any) => {
      alert(err.detail || 'Failed to create account');
    }
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
      <div className="bg-bg-surface w-full max-w-md rounded-xl shadow-xl border border-border-subtle p-6">
        <h2 className="text-xl font-bold mb-4 text-text-base">New Account</h2>
        <form onSubmit={handleSubmit((d) => createMutation.mutate(d))} className="space-y-4">
          <div>
            <label className="block text-sm font-medium mb-1 text-text-base">Name</label>
            <Input {...register('displayName', { required: true })} />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1 text-text-base">Email</label>
            <Input type="email" {...register('email', { required: true })} />
          </div>
          <div>
            <label className="block text-sm font-medium mb-1 text-text-base">Role</label>
            <select 
              {...register('role')}
              className="w-full rounded-md border border-border-subtle bg-bg-surface px-3 py-2 text-sm text-text-base focus:outline-none focus:ring-2 focus:ring-accent"
            >
              {canManageEmployee && <option value="EMPLOYEE">Employee</option>}
              {canManageHR && <option value="HR">HR</option>}
            </select>
          </div>
          <div className="flex justify-end space-x-2 pt-4">
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={isSubmitting || createMutation.isPending}>
              Create
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

function TempCredsModal({ creds, onClose }: { creds: TemporaryCredentialResponse, onClose: () => void }) {
  const [copied, setCopied] = useState(false);

  const copyToClipboard = () => {
    navigator.clipboard.writeText(creds.temporaryPassword!);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
      <div className="bg-bg-surface w-full max-w-lg rounded-xl shadow-2xl border border-border-subtle p-8 text-center">
        <ShieldAlert className="w-12 h-12 text-status-pending mx-auto mb-4" />
        <h2 className="text-2xl font-bold mb-2 text-text-base">Temporary Password</h2>
        <p className="text-text-muted mb-6">
          This password will only be shown exactly once. It is stored securely as a hash and cannot be retrieved again.
        </p>

        <div className="bg-bg-inactive p-6 rounded-lg mb-6">
          <div className="font-mono text-3xl tracking-widest text-text-base font-bold break-all">
            {creds.temporaryPassword}
          </div>
        </div>

        <Button onClick={copyToClipboard} variant="secondary" className="mb-8 w-full max-w-xs">
          {copied ? <CheckCircle className="w-4 h-4 mr-2 text-status-success" /> : <Copy className="w-4 h-4 mr-2" />}
          {copied ? 'Copied!' : 'Copy to clipboard'}
        </Button>

        <p className="text-sm text-status-destructive font-medium mb-6">
          Please deliver this password out of band securely.
        </p>

        <Button onClick={onClose} className="w-full">
          I've saved this password
        </Button>
      </div>
    </div>
  );
}
