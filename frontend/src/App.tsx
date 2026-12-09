import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthProvider } from './auth/AuthProvider';
import { RequireAuth, RequireCapability } from './auth/RequireAuth';
import { ThemeProvider } from './components/ThemeProvider';
import { AppShell } from './components/layout/AppShell';

import Login from './routes/Login';
import ChangePassword from './routes/ChangePassword';
import Dashboard from './routes/Dashboard';
import Tasks from './routes/Tasks';
import Documents from './routes/Documents';
import DocumentDetail from './routes/DocumentDetail';
import Meetings from './routes/Meetings';
import MeetingDetail from './routes/MeetingDetail';
import Assistant from './routes/Assistant';
import Accounts from './routes/Accounts';
import Search from './routes/Search';
import Audit from './routes/Audit';
import AssistantUsage from './routes/AssistantUsage';
import Profile from './routes/Profile';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider defaultTheme="light" storageKey="synapse-theme">
        <AuthProvider>
          <BrowserRouter>
            <Routes>
              <Route path="/login" element={<Login />} />
              
              <Route path="/" element={<RequireAuth><AppShell /></RequireAuth>}>
                <Route index element={<Navigate to="/dashboard" replace />} />
                <Route path="change-password" element={<ChangePassword />} />
                <Route path="dashboard" element={<Dashboard />} />
                <Route path="tasks" element={<Tasks />} />
                <Route path="documents" element={<Documents />} />
                <Route path="documents/:id" element={<DocumentDetail />} />
                <Route path="meetings" element={<Meetings />} />
                <Route path="meetings/:id" element={<MeetingDetail />} />
                <Route path="assistant" element={<Assistant />} />
                <Route path="assistant/:conversationId" element={<Assistant />} />
                <Route path="search" element={<Search />} />
                <Route path="profile" element={<Profile />} />
                
                <Route path="accounts" element={
                  <RequireCapability capability={['hr_account:manage', 'employee_account:manage']}>
                    <Accounts />
                  </RequireCapability>
                } />
                
                <Route path="audit" element={
                  <RequireCapability capability="audit_log:read">
                    <Audit />
                  </RequireCapability>
                } />

                <Route path="assistant-usage" element={
                  <RequireCapability capability="org_settings:manage">
                    <AssistantUsage />
                  </RequireCapability>
                } />
              </Route>
            </Routes>
          </BrowserRouter>
        </AuthProvider>
      </ThemeProvider>
    </QueryClientProvider>
  );
}
