import React, { useState } from 'react';
import { Outlet, Link, useLocation } from 'react-router-dom';
import { useAuth, useCapability } from '../../auth/AuthProvider';
import { Home, CheckSquare, FileText, Search, Users, Shield, LogOut, Menu, X, Mic, Bot, Eye, Gauge } from 'lucide-react';
import { useWorkspace } from '../../workspace/useWorkspace';
import { cn } from '../../lib/cn';
import { CommandPalette } from './CommandPalette';

export function AppShell() {
  const { session, logout } = useAuth();
  const { elevated, exit } = useWorkspace();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  const canManageHR = useCapability('hr_account:manage');
  const canManageEmployee = useCapability('employee_account:manage');
  const canReadAudit = useCapability('audit_log:read');
  const canSeeUsage = useCapability('org_settings:manage');
  const showAccounts = canManageHR || canManageEmployee;

  const navigation = [
    { name: 'Dashboard', href: '/dashboard', icon: Home },
    { name: 'Tasks', href: '/tasks', icon: CheckSquare },
    { name: 'Documents', href: '/documents', icon: FileText },
    { name: 'Meetings', href: '/meetings', icon: Mic },
    { name: 'Search', href: '/search', icon: Search },
    { name: 'Assistant', href: '/assistant', icon: Bot },
  ];

  if (showAccounts) {
    navigation.push({ name: 'Accounts', href: '/accounts', icon: Users });
  }
  if (canReadAudit) {
    navigation.push({ name: 'Audit Log', href: '/audit', icon: Shield });
  }
  if (canSeeUsage) {
    navigation.push({ name: 'Assistant Usage', href: '/assistant-usage', icon: Gauge });
  }

  const handleLogout = () => {
    logout();
  };

  return (
    <div className="flex h-screen bg-bg-base overflow-hidden">
      {/* Mobile sidebar backdrop */}
      {mobileMenuOpen && (
        <div 
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar */}
      <div className={cn(
        "fixed inset-y-0 left-0 z-50 w-64 bg-bg-surface border-r border-border-subtle transform transition-transform duration-200 ease-in-out lg:translate-x-0 lg:static lg:inset-auto",
        mobileMenuOpen ? "translate-x-0" : "-translate-x-full"
      )}>
        <div className="flex h-14 shrink-0 items-center px-4 border-b border-border-subtle">
          <span className="text-lg font-semibold text-text-base">SynapseOS</span>
          <button 
            className="ml-auto lg:hidden text-text-muted hover:text-text-base"
            onClick={() => setMobileMenuOpen(false)}
          >
            <X className="w-5 h-5" />
          </button>
        </div>
        
        <div className="flex flex-col flex-grow overflow-y-auto pt-4 pb-4">
          <nav className="flex-1 px-2 space-y-1">
            {navigation.map((item) => {
              // Segment match: /assistant must not light up on /assistant-usage.
              const isActive = location.pathname === item.href || location.pathname.startsWith(`${item.href}/`);
              return (
                <Link
                  key={item.name}
                  to={item.href}
                  className={cn(
                    "group flex items-center px-2 py-2 text-sm font-medium rounded-md",
                    isActive
                      ? "bg-bg-inactive text-text-base"
                      : "text-text-muted hover:bg-bg-inactive hover:text-text-base"
                  )}
                  onClick={() => setMobileMenuOpen(false)}
                >
                  <item.icon
                    className={cn(
                      "mr-3 flex-shrink-0 h-5 w-5",
                      isActive ? "text-text-base" : "text-text-muted group-hover:text-text-base"
                    )}
                    aria-hidden="true"
                  />
                  {item.name}
                </Link>
              );
            })}
          </nav>
        </div>
        <div className="flex-shrink-0 flex border-t border-border-subtle p-4">
          <div className="flex-shrink-0 w-full group block">
            <div className="flex items-center">
              <div className="ml-3">
                <p className="text-sm font-medium text-text-base">{session?.user?.displayName}</p>
                <p className="text-xs font-medium text-text-muted group-hover:text-text-base">View profile</p>
              </div>
              <button onClick={handleLogout} className="ml-auto text-text-muted hover:text-text-base p-1 rounded-md" aria-label="Sign out">
                <LogOut className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Main area */}
      <div className="flex flex-col flex-1 min-w-0 overflow-hidden">
        {/* Topbar */}
        <div className="lg:hidden flex h-14 shrink-0 items-center gap-x-4 border-b border-border-subtle bg-bg-surface px-4 sm:gap-x-6 sm:px-6 lg:px-8">
          <button
            type="button"
            className="-m-2.5 p-2.5 text-text-muted hover:text-text-base"
            onClick={() => setMobileMenuOpen(true)}
          >
            <span className="sr-only">Open sidebar</span>
            <Menu className="h-5 w-5" aria-hidden="true" />
          </button>
          <div className="flex-1 text-sm font-semibold leading-6 text-text-base">SynapseOS</div>
        </div>

        {/* Desktop topbar for command palette hint */}
        <div className="hidden lg:flex h-14 shrink-0 items-center justify-end px-6 border-b border-border-subtle bg-bg-surface">
          <button 
            onClick={() => setPaletteOpen(true)}
            className="flex items-center text-sm text-text-muted hover:text-text-base bg-bg-inactive px-3 py-1.5 rounded-md border border-border-subtle"
          >
            <Search className="w-4 h-4 mr-2" />
            <span className="mr-4">Search...</span>
            <kbd className="font-sans font-semibold border border-border-subtle rounded px-1.5 py-0.5 text-[10px] bg-bg-surface">⌘K</kbd>
          </button>
        </div>

        {elevated !== null && (
          // Persistent while elevated: HR must never lose track of whose
          // workspace they are in. Every request made now is audited.
          <div
            role="status"
            className="flex shrink-0 items-center gap-3 border-b border-status-pending/30 bg-status-pending/10 px-4 py-2 text-sm text-text-base sm:px-6 lg:px-8"
          >
            <Eye className="h-4 w-4 shrink-0 text-status-pending" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">
              Viewing <strong>{elevated.subjectName}</strong>'s workspace — audited elevated access. Reason: {elevated.justification}
            </span>
            <button
              onClick={exit}
              className="shrink-0 rounded-md border border-border-subtle bg-bg-surface px-2.5 py-1 text-xs font-medium hover:bg-bg-inactive"
            >
              Return to my workspace
            </button>
          </div>
        )}

        <main className="flex-1 relative overflow-y-auto focus:outline-none">
          <div className="py-6 px-4 sm:px-6 lg:px-8 max-w-7xl mx-auto h-full">
            <Outlet />
          </div>
        </main>
      </div>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
