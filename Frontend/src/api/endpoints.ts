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
  ActorResponse,
  CreateTaskDto,
  ListTasksQuery,
  TaskPageResponse,
  TaskResponse,
  TaskStatus,
  TaskSummaryResponse,
  UpdateTaskDto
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

export const tasksApi = {
  list: (query: ListTasksQuery = {}) => {
    const params = new URLSearchParams();
    // Arrays repeat the key — `?status=TODO&status=IN_PROGRESS` — which is what
    // the API's DTO expects.
    for (const value of query.status ?? []) params.append('status', value);
    for (const value of query.priority ?? []) params.append('priority', value);
    if (query.overdueOnly === true) params.set('overdueOnly', 'true');
    if (query.search) params.set('search', query.search);
    if (query.sortBy) params.set('sortBy', query.sortBy);
    if (query.direction) params.set('direction', query.direction);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    if (query.subjectUserId) params.set('subjectUserId', query.subjectUserId);
    if (query.justification) params.set('justification', query.justification);

    const suffix = params.toString() ? `?${params.toString()}` : '';
    return apiFetch<TaskPageResponse>(`/api/v1/tasks${suffix}`, { method: 'GET' });
  },

  summary: (subjectUserId?: string) =>
    apiFetch<TaskSummaryResponse>(
      `/api/v1/tasks/summary${subjectUserId ? `?subjectUserId=${subjectUserId}` : ''}`,
      { method: 'GET' },
    ),

  get: (taskId: string) => apiFetch<TaskResponse>(`/api/v1/tasks/${taskId}`, { method: 'GET' }),

  create: (data: CreateTaskDto, subjectUserId?: string) =>
    apiFetch<TaskResponse>(
      `/api/v1/tasks${subjectUserId ? `?subjectUserId=${subjectUserId}` : ''}`,
      { method: 'POST', body: JSON.stringify(data) },
    ),

  update: (taskId: string, data: UpdateTaskDto) =>
    apiFetch<TaskResponse>(`/api/v1/tasks/${taskId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  setStatus: (taskId: string, status: TaskStatus) =>
    apiFetch<TaskResponse>(`/api/v1/tasks/${taskId}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    }),

  remove: (taskId: string) => apiFetch<void>(`/api/v1/tasks/${taskId}`, { method: 'DELETE' }),
};
