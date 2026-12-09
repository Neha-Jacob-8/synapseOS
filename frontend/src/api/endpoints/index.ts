import { apiClient } from '../client';
import { TranscriptSegmentResponse, AcceptActionItemDto, ActionItemResponse, ChatTurnResponse, ConversationDetailResponse, ConversationResponse, DashboardResponse, MeetingPageResponse, MeetingResponse, MeetingUploadTicketResponse, PendingActionResponse, RecommendationsResponse, TranscriptResponse, LogInDto, SessionResponse, LogOutDto, ChangePasswordDto, ActorResponse, AuditEntryResponse, CreateAccountDto, TemporaryCredentialResponse, AccountResponse, CreateTaskDto, TaskResponse, TaskPageResponse, TaskSummaryResponse, UpdateTaskDto, ChangeTaskStatusDto, RequestUploadDto, UploadTicketResponse, DocumentResponse, DocumentPageResponse, DownloadUrlResponse, SearchResponse, AssistantUsageResponse } from '../types';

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
  /** HR, while viewing an employee's workspace: the client adds the subject. */
  reassign: (id: string, assigneeId: string) =>
    apiClient.post<TaskResponse>(`/api/v1/tasks/${id}/reassign`, { assigneeId }).then(res => res.data),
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

// MEETINGS (Phase 6)
export const meetings = {
  uploadUrl: (data: { filename: string; mimeType: string; sizeBytes: number; title?: string; recordedAt?: string; language?: string }) =>
    apiClient.post<MeetingUploadTicketResponse>('/api/v1/meetings/upload-url', data).then(res => res.data),
  confirm: (id: string) => apiClient.post<MeetingResponse>(`/api/v1/meetings/${id}/confirm`).then(res => res.data),
  list: (params: { search?: string; limit?: number; offset?: number } = {}) =>
    apiClient.get<MeetingPageResponse>('/api/v1/meetings', { params }).then(res => res.data),
  get: (id: string) => apiClient.get<MeetingResponse>(`/api/v1/meetings/${id}`).then(res => res.data),
  transcript: (id: string) => apiClient.get<TranscriptResponse>(`/api/v1/meetings/${id}/transcript`).then(res => res.data),
  audioUrl: (id: string) => apiClient.get<{ url: string; expiresAt: string }>(`/api/v1/meetings/${id}/audio-url`).then(res => res.data),
  update: (id: string, data: { title?: string; recordedAt?: string | null }) =>
    apiClient.patch<MeetingResponse>(`/api/v1/meetings/${id}`, data).then(res => res.data),
  retry: (id: string) => apiClient.post<MeetingResponse>(`/api/v1/meetings/${id}/retry`).then(res => res.data),
  remove: (id: string) => apiClient.delete<void>(`/api/v1/meetings/${id}`).then(res => res.data),
  correctLine: (id: string, position: number, text: string) =>
    apiClient.patch<TranscriptSegmentResponse>(`/api/v1/meetings/${id}/transcript/segments/${position}`, { text }).then(res => res.data),
  revertLine: (id: string, position: number) =>
    apiClient.post<TranscriptSegmentResponse>(`/api/v1/meetings/${id}/transcript/segments/${position}/revert`).then(res => res.data),
  regenerateSummary: (id: string) =>
    apiClient.post<MeetingResponse>(`/api/v1/meetings/${id}/regenerate-summary`).then(res => res.data),
  actionItems: (id: string) =>
    apiClient.get<{ items: ActionItemResponse[] }>(`/api/v1/meetings/${id}/action-items`).then(res => res.data.items),
  acceptActionItem: (meetingId: string, itemId: string, data: AcceptActionItemDto = {}) =>
    apiClient.post<ActionItemResponse>(`/api/v1/meetings/${meetingId}/action-items/${itemId}/accept`, data).then(res => res.data),
  discardActionItem: (meetingId: string, itemId: string) =>
    apiClient.post<ActionItemResponse>(`/api/v1/meetings/${meetingId}/action-items/${itemId}/discard`).then(res => res.data),
};

// ASSISTANT (Phase 8) — streaming chat lives in lib/chat-stream.ts
export const assistant = {
  chat: (message: string, conversationId?: string) =>
    apiClient.post<ChatTurnResponse>('/api/v1/assistant/chat', { message, conversationId }).then(res => res.data),
  conversations: () =>
    apiClient.get<{ items: ConversationResponse[] }>('/api/v1/assistant/conversations').then(res => res.data.items),
  conversation: (id: string) =>
    apiClient.get<ConversationDetailResponse>(`/api/v1/assistant/conversations/${id}`).then(res => res.data),
  removeConversation: (id: string) => apiClient.delete<void>(`/api/v1/assistant/conversations/${id}`).then(res => res.data),
  confirm: (actionId: string) =>
    apiClient.post<PendingActionResponse>(`/api/v1/assistant/pending-actions/${actionId}/confirm`).then(res => res.data),
  cancel: (actionId: string) =>
    apiClient.post<PendingActionResponse>(`/api/v1/assistant/pending-actions/${actionId}/cancel`).then(res => res.data),
  /** Admin only (org_settings:manage). */
  usage: (days: number) =>
    apiClient.get<AssistantUsageResponse>('/api/v1/assistant/usage', { params: { days } }).then(res => res.data),
};

// DASHBOARD (Phase 9)
export const dashboard = {
  get: () => apiClient.get<DashboardResponse>('/api/v1/dashboard').then(res => res.data),
  recommendations: () => apiClient.get<RecommendationsResponse>('/api/v1/dashboard/recommendations').then(res => res.data),
};
