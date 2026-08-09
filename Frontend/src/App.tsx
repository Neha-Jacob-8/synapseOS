import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthProvider';
import { RequireAuth, RequireCapability } from './auth/RequireAuth';
import { ToastProvider } from './components/ui/Toast';
import { AppShell } from './layout/AppShell';

import { Login } from './features/auth/Login';
import { ChangePassword } from './features/auth/ChangePassword';
import { Dashboard } from './features/dashboard/Dashboard';
import { TasksList } from './features/tasks/TasksList';
import { AccountsList } from './features/accounts/AccountsList';
import { AuditLog } from './features/audit/AuditLog';
import { Profile } from './features/profile/Profile';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false, // Don't retry automatically on error
      refetchOnWindowFocus: false,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <ToastProvider>
          <AuthProvider>
            <Routes>
              {/* Public route */}
              <Route path="/login" element={<Login />} />

              {/* Forced password rotation route (no shell) */}
              <Route 
                path="/change-password" 
                element={
                  <RequireAuth>
                    <ChangePassword />
                  </RequireAuth>
                } 
              />

              {/* Authenticated routes inside AppShell */}
              <Route element={<RequireAuth><AppShell /></RequireAuth>}>
                <Route path="/" element={<Navigate to="/dashboard" replace />} />
                <Route path="/dashboard" element={<Dashboard />} />
                {/*
                  * No capability guard: tasks are personal workspace data, and
                  * EVERY authenticated user has their own. Gating this on a
                  * capability would lock employees out of their own work —
                  * they hold none by design.
                  */}
                <Route path="/tasks" element={<TasksList />} />
                <Route 
                  path="/accounts" 
                  element={
                    <RequireCapability capability={['hr_account:manage', 'employee_account:manage']}>
                      <AccountsList />
                    </RequireCapability>
                  } 
                />
                <Route 
                  path="/audit" 
                  element={
                    <RequireCapability capability="audit_log:read">
                      <AuditLog />
                    </RequireCapability>
                  } 
                />
                <Route path="/profile" element={<Profile />} />
              </Route>

              {/* Fallback */}
              <Route path="*" element={<Navigate to="/dashboard" replace />} />
            </Routes>
          </AuthProvider>
        </ToastProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
}
