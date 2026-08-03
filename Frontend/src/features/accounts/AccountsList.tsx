import React, { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { accountsApi } from '../../api/endpoints';
import { AccountResponse } from '../../api/types';
import { ApiError } from '../../api/client';
import { useAuth } from '../../auth/AuthProvider';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../../components/ui/Table';
import { Badge, Select, Skeleton } from '../../components/ui/Misc';
import { ConfirmDialog } from '../../components/ui/Modal';
import { useToast } from '../../components/ui/Toast';
import { formatDate } from '../../lib/utils';
import { CreateAccountModal } from './CreateAccountModal';
import { TempPasswordDialog } from './TempPasswordDialog';
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from '../../components/ui/DropdownMenu';
import { MoreHorizontal, Plus, Search } from 'lucide-react';

export function AccountsList() {
  const { user: currentUser } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [tempPasswordData, setTempPasswordData] = useState<{ password?: string; expiresAt?: string } | null>(null);
  
  // Action Modals State
  const [confirmAction, setConfirmAction] = useState<{ type: 'DEACTIVATE' | 'RESET'; user: AccountResponse } | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);

  const { data: accounts, isLoading, isError, error } = useQuery({
    queryKey: ['accounts'],
    queryFn: accountsApi.list,
  });

  const filteredAccounts = useMemo(() => {
    if (!accounts) return [];
    return accounts.filter(acc => {
      const matchSearch = acc.displayName.toLowerCase().includes(search.toLowerCase()) || 
                          acc.email.toLowerCase().includes(search.toLowerCase());
      const matchStatus = statusFilter === 'ALL' || acc.status === statusFilter;
      return matchSearch && matchStatus;
    });
  }, [accounts, search, statusFilter]);

  const deactivateMutation = useMutation({
    mutationFn: accountsApi.deactivate,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
      toast({ message: 'Account deactivated.', type: 'success' });
      setConfirmAction(null);
    },
    onError: (err: any) => {
      if (err instanceof ApiError && err.code === 'identity.self_lifecycle_change') {
        toast({ message: 'You cannot deactivate your own account.', type: 'error' });
      } else {
        toast({ message: err.detail || 'Failed to deactivate account', type: 'error', requestId: err?.requestId });
      }
      setConfirmAction(null);
    }
  });

  const activateMutation = useMutation({
    mutationFn: accountsApi.activate,
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['accounts'] });
      toast({ message: 'Account activated.', type: 'success' });
    },
    onError: (err: any) => {
      toast({ message: err.detail || 'Failed to activate account', type: 'error', requestId: err?.requestId });
    }
  });

  const resetMutation = useMutation({
    mutationFn: accountsApi.resetCredential,
    onSuccess: (data) => {
      toast({ message: 'Credential reset successful.', type: 'success' });
      setConfirmAction(null);
      setTempPasswordData({ password: data.temporaryPassword, expiresAt: data.expiresAt });
    },
    onError: (err: any) => {
      toast({ message: err.detail || 'Failed to reset credential', type: 'error', requestId: err?.requestId });
      setConfirmAction(null);
    }
  });

  const renderStatus = (status: string) => {
    switch (status) {
      case 'ACTIVE': return <Badge variant="success">Active</Badge>;
      case 'PENDING': return <Badge variant="warning">Pending</Badge>;
      case 'DEACTIVATED': return <Badge variant="default">Deactivated</Badge>;
      default: return <Badge>{status}</Badge>;
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Accounts</h1>
          <p className="text-sm text-text-secondary">Manage access and identity for your organization.</p>
        </div>
        <Button onClick={() => setIsCreateOpen(true)} className="shrink-0">
          <Plus size={16} className="mr-2" /> New Account
        </Button>
      </div>

      <div className="flex flex-col sm:flex-row gap-4">
        <div className="relative flex-1 max-w-sm">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-text-muted" size={16} />
          <Input 
            placeholder="Search accounts..." 
            className="pl-9"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <Select 
          className="w-full sm:w-48"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="ALL">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="PENDING">Pending</option>
          <option value="DEACTIVATED">Deactivated</option>
        </Select>
      </div>

      <div className="rounded-md border bg-bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="w-[50px]"></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading ? (
              Array.from({ length: 5 }).map((_, i) => (
                <TableRow key={i}>
                  <TableCell><Skeleton className="h-4 w-32" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-40" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-20" /></TableCell>
                  <TableCell><Skeleton className="h-6 w-16 rounded-full" /></TableCell>
                  <TableCell><Skeleton className="h-4 w-24" /></TableCell>
                  <TableCell></TableCell>
                </TableRow>
              ))
            ) : isError ? (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-color-danger-text">
                  Failed to load accounts.
                </TableCell>
              </TableRow>
            ) : filteredAccounts.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="h-32 text-center text-text-secondary">
                  No accounts found matching your filters.
                </TableCell>
              </TableRow>
            ) : (
              filteredAccounts.map((acc) => (
                <TableRow key={acc.id}>
                  <TableCell className="font-medium">{acc.displayName}</TableCell>
                  <TableCell className="text-text-secondary">{acc.email}</TableCell>
                  <TableCell>{acc.role}</TableCell>
                  <TableCell>{renderStatus(acc.status)}</TableCell>
                  <TableCell className="text-text-secondary text-sm">{formatDate(acc.createdAt)}</TableCell>
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger onClick={() => setOpenMenuId(openMenuId === acc.id ? null : acc.id)}>
                        <MoreHorizontal size={16} />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent 
                        isOpen={openMenuId === acc.id} 
                        onClose={() => setOpenMenuId(null)}
                      >
                        {acc.status === 'DEACTIVATED' ? (
                          <DropdownMenuItem onClick={() => {
                            setOpenMenuId(null);
                            activateMutation.mutate(acc.id);
                          }}>
                            Activate Account
                          </DropdownMenuItem>
                        ) : (
                          <>
                            <DropdownMenuItem onClick={() => {
                              setOpenMenuId(null);
                              setConfirmAction({ type: 'RESET', user: acc });
                            }}>
                              Reset Password
                            </DropdownMenuItem>
                            {acc.id !== currentUser?.id && (
                              <DropdownMenuItem 
                                isDestructive 
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setConfirmAction({ type: 'DEACTIVATE', user: acc });
                                }}
                              >
                                Deactivate
                              </DropdownMenuItem>
                            )}
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <CreateAccountModal 
        isOpen={isCreateOpen} 
        onClose={() => setIsCreateOpen(false)}
        onSuccess={(data) => {
          setIsCreateOpen(false);
          setTempPasswordData(data);
        }}
      />

      <TempPasswordDialog 
        isOpen={!!tempPasswordData} 
        onClose={() => setTempPasswordData(null)}
        password={tempPasswordData?.password}
        expiresAt={tempPasswordData?.expiresAt}
      />

      <ConfirmDialog
        isOpen={confirmAction?.type === 'DEACTIVATE'}
        onClose={() => setConfirmAction(null)}
        onConfirm={() => confirmAction?.user && deactivateMutation.mutate(confirmAction.user.id)}
        title="Deactivate Account"
        description={`${confirmAction?.user.displayName} will be signed out immediately and will not be able to log in. Their data will be retained.`}
        confirmText="Deactivate"
        isDestructive
        isLoading={deactivateMutation.isPending}
      />

      <ConfirmDialog
        isOpen={confirmAction?.type === 'RESET'}
        onClose={() => setConfirmAction(null)}
        onConfirm={() => confirmAction?.user && resetMutation.mutate(confirmAction.user.id)}
        title="Reset Password"
        description={`This will end every live session for ${confirmAction?.user.displayName} and generate a new temporary password. They will be signed out everywhere immediately.`}
        confirmText="Reset Password"
        isDestructive
        isLoading={resetMutation.isPending}
      />
    </div>
  );
}
