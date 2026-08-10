import { apiClient } from '../client';
import { LogInDto, SessionResponse, LogOutDto, ChangePasswordDto, ActorResponse, AuditEntryResponse, CreateAccountDto, TemporaryCredentialResponse, AccountResponse, CreateTaskDto, TaskResponse, TaskPageResponse, TaskSummaryResponse, UpdateTaskDto, ChangeTaskStatusDto, RequestUploadDto, UploadTicketResponse, DocumentResponse, DocumentPageResponse, DownloadUrlResponse, SearchResponse } from '../types';

// AUTH
export const auth = {
  login: (data: LogInDto) => apiClient.post<SessionResponse>('/api/v1/auth/login', data).then(res => res.data),
  logout: (data: LogOutDto = { everywhere: false }) => apiClient.post<void>('/api/v1/auth/logout', data).then(res => res.data),
  changePassword: (data: ChangePasswordDto) => apiClient.post<SessionResponse>('/api/v1/auth/password', data).then(res => res.data),
  me: () => apiClient.get<ActorResponse>('/api/v1/auth/me').then(res => res.data),
};

// ACCOUNTS
export const accounts = {
  create: (data: CreateAccountDto) => apiClient.post<TemporaryCredentialResponse>('/api/v1/accounts', data).then(res => res.data),
  list: () => apiClient.get<AccountResponse[]>('/api/v1/accounts').then(res => res.data),
  activate: (id: string) => apiClient.post<void>(`/api/v1/accounts/${id}/activate`).then(res => res.data),
  deactivate: (id: string) => apiClient.post<void>(`/api/v1/accounts/${id}/deactivate`).then(res => res.data),
  reset: (id: string) => apiClient.post<TemporaryCredentialResponse>(`/api/v1/accounts/${id}/credential-reset`).then(res => res.data),
};

// AUDIT
export const audit = {
  list: (params: { subjectUserId?: string; actorUserId?: string; before?: string; limit?: number }) => 
    apiClient.get<AuditEntryResponse[]>('/api/v1/audit', { params }).then(res => res.data),
};

// TASKS
export const tasks = {
  create: (data: CreateTaskDto) => apiClient.post<TaskResponse>('/api/v1/tasks', data).then(res => res.data),
  list: (params: any) => apiClient.get<TaskPageResponse>('/api/v1/tasks', { params }).then(res => res.data),
  summary: () => apiClient.get<TaskSummaryResponse>('/api/v1/tasks/summary').then(res => res.data),
  get: (id: string) => apiClient.get<TaskResponse>(`/api/v1/tasks/${id}`).then(res => res.data),
  update: (id: string, data: UpdateTaskDto) => apiClient.patch<TaskResponse>(`/api/v1/tasks/${id}`, data).then(res => res.data),
  remove: (id: string) => apiClient.delete<void>(`/api/v1/tasks/${id}`).then(res => res.data),
  setStatus: (id: string, data: ChangeTaskStatusDto) => apiClient.post<TaskResponse>(`/api/v1/tasks/${id}/status`, data).then(res => res.data),
};

// DOCUMENTS
export const documents = {
  uploadUrl: (data: RequestUploadDto) => apiClient.post<UploadTicketResponse>('/api/v1/documents/upload-url', data).then(res => res.data),
  confirm: (id: string) => apiClient.post<DocumentResponse>(`/api/v1/documents/${id}/confirm`).then(res => res.data),
  list: (params: any) => apiClient.get<DocumentPageResponse>('/api/v1/documents', { params }).then(res => res.data),
  get: (id: string) => apiClient.get<DocumentResponse>(`/api/v1/documents/${id}`).then(res => res.data),
  remove: (id: string) => apiClient.delete<void>(`/api/v1/documents/${id}`).then(res => res.data),
  downloadUrl: (id: string) => apiClient.get<DownloadUrlResponse>(`/api/v1/documents/${id}/download-url`).then(res => res.data),
  retry: (id: string) => apiClient.post<DocumentResponse>(`/api/v1/documents/${id}/retry`).then(res => res.data),
};

// SEARCH
export const search = {
  query: (params: any) => apiClient.get<SearchResponse>('/api/v1/search', { params }).then(res => res.data),
};
