import React from 'react';
import { NavLink } from 'react-router-dom';
import { LayoutDashboard, ListTodo, Users, Activity, X } from 'lucide-react';
import { useAuth, useCapability } from '../auth/AuthProvider';
import { cn } from '../lib/utils';

export function Sidebar({ onClose }: { onClose: () => void }) {
  const { user } = useAuth();
  
  const canManageHRAccounts = useCapability('hr_account:manage');
  const canManageEmployeeAccounts = useCapability('employee_account:manage');
  const canManageAccounts = canManageHRAccounts || canManageEmployeeAccounts;
  const canReadAudit = useCapability('audit_log:read');

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-16 items-center justify-between px-6 border-b">
        <span className="text-xl font-bold tracking-tight">SynapseOS</span>
        <button className="md:hidden text-text-muted hover:text-text-primary" onClick={onClose}>
          <X size={20} />
          <span className="sr-only">Close sidebar</span>
        </button>
      </div>

      <nav className="flex-1 space-y-1 p-4">
        <NavLink
          to="/dashboard"
          className={({ isActive }) => cn(
            "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
            isActive ? "bg-bg-secondary text-text-primary" : "text-text-secondary hover:bg-bg-secondary/50 hover:text-text-primary"
          )}
        >
          <LayoutDashboard size={18} />
          Dashboard
        </NavLink>

        <NavLink
          to="/tasks"
          className={({ isActive }) => cn(
            "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
            isActive ? "bg-bg-secondary text-text-primary" : "text-text-secondary hover:bg-bg-secondary/50 hover:text-text-primary"
          )}
        >
          <ListTodo size={18} />
          Tasks
        </NavLink>

        {canManageAccounts && (
          <NavLink
            to="/accounts"
            className={({ isActive }) => cn(
              "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
              isActive ? "bg-bg-secondary text-text-primary" : "text-text-secondary hover:bg-bg-secondary/50 hover:text-text-primary"
            )}
          >
            <Users size={18} />
            Accounts
          </NavLink>
        )}

        {canReadAudit && (
          <NavLink
            to="/audit"
            className={({ isActive }) => cn(
              "flex items-center gap-3 rounded-md px-3 py-2 text-sm font-medium transition-colors",
              isActive ? "bg-bg-secondary text-text-primary" : "text-text-secondary hover:bg-bg-secondary/50 hover:text-text-primary"
            )}
          >
            <Activity size={18} />
            Audit Log
          </NavLink>
        )}
      </nav>

      <div className="border-t p-4">
        <NavLink 
          to="/profile"
          className={({ isActive }) => cn(
            "flex flex-col gap-0.5 rounded-md p-3 transition-colors",
            isActive ? "bg-bg-secondary" : "hover:bg-bg-secondary/50"
          )}
        >
          <span className="text-sm font-medium text-text-primary truncate">{user?.displayName}</span>
          <span className="text-xs text-text-muted truncate">{user?.email}</span>
          <span className="mt-1 inline-flex w-fit items-center rounded bg-bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-text-secondary ring-1 ring-inset ring-border">
            {user?.role}
          </span>
        </NavLink>
      </div>
    </div>
  );
}
