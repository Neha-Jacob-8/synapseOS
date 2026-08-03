import { apiFetch } from './client';
import {
  LogInDto,
  SessionResponse,
  LogOutDto,
  ChangePasswordDto,
  CreateAccountDto,
  TemporaryCredentialResponse,
  AccountResponse,
  AuditEntryResponse,
  ActorResponse
} from './types';

export const authApi = {
  login: (data: LogInDto) => apiFetch<SessionResponse>('/api/v1/auth/login', { method: 'POST', body: JSON.stringify(data) }),
  refresh: () => apiFetch<SessionResponse>('/api/v1/auth/refresh', { method: 'POST' }),
  logout: (data: LogOutDto) => apiFetch<void>('/api/v1/auth/logout', { method: 'POST', body: JSON.stringify(data) }),
  changePassword: (data: ChangePasswordDto) => apiFetch<SessionResponse>('/api/v1/auth/password', { method: 'POST', body: JSON.stringify(data) }),
  getMe: () => apiFetch<ActorResponse>('/api/v1/auth/me', { method: 'GET' }),
};

export const accountsApi = {
  list: () => apiFetch<AccountResponse[]>('/api/v1/accounts', { method: 'GET' }),
  create: (data: CreateAccountDto) => apiFetch<TemporaryCredentialResponse>('/api/v1/accounts', { method: 'POST', body: JSON.stringify(data) }),
  activate: (userId: string) => apiFetch<void>(`/api/v1/accounts/${userId}/activate`, { method: 'POST' }),
  deactivate: (userId: string) => apiFetch<void>(`/api/v1/accounts/${userId}/deactivate`, { method: 'POST' }),
  resetCredential: (userId: string) => apiFetch<TemporaryCredentialResponse>(`/api/v1/accounts/${userId}/credential-reset`, { method: 'POST' }),
};

export const auditApi = {
  list: (params: { subjectUserId?: string; actorUserId?: string; before?: string; limit?: number }) => {
    const searchParams = new URLSearchParams();
    if (params.subjectUserId) searchParams.set('subjectUserId', params.subjectUserId);
    if (params.actorUserId) searchParams.set('actorUserId', params.actorUserId);
    if (params.before) searchParams.set('before', params.before);
    if (params.limit) searchParams.set('limit', params.limit.toString());
    const query = searchParams.toString() ? `?${searchParams.toString()}` : '';
    return apiFetch<AuditEntryResponse[]>(`/api/v1/audit${query}`, { method: 'GET' });
  }
};
