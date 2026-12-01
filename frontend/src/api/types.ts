export interface ApiError {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  code?: string;
  instance?: string;
  requestId?: string;
}

export type Role = 'ADMIN' | 'HR' | 'EMPLOYEE';
export type AccountStatus = 'PENDING' | 'ACTIVE' | 'DEACTIVATED';
export type TaskStatus = 'TODO' | 'IN_PROGRESS' | 'DONE' | 'CANCELLED';
export type TaskPriority = 'LOW' | 'MEDIUM' | 'HIGH' | 'URGENT';
export type DocumentStatus = 'AWAITING_UPLOAD' | 'EXTRACTING' | 'SUMMARISING' | 'READY' | 'FAILED_EXTRACTION' | 'FAILED_SUMMARY';

export interface AuditEntryResponse {
  id: string;
  action: 'WORKSPACE_ELEVATED_ACCESS' | 'ACCOUNT_CREATED' | 'ACCOUNT_ACTIVATED' | 'ACCOUNT_DEACTIVATED' | 'CREDENTIAL_RESET' | 'PASSWORD_CHANGED' | 'SESSION_REUSE_DETECTED';
  actorUserId: string;
  actorDisplayName: string;
  subjectUserId: string | null;
  subjectDisplayName: string | null;
  justification: string | null;
  correlationId: string | null;
  occurredAt: string;
}

export interface LogInDto {
  email: string;
  password?: string;
}

export interface ActorResponse {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: AccountStatus;
  capabilities: string[];
}

export interface SessionResponse {
  accessToken: string;
  accessTokenExpiresAt: string;
  mustChangePassword: boolean;
  user: ActorResponse;
}

export interface LogOutDto {
  everywhere?: boolean;
}

export interface ChangePasswordDto {
  currentPassword?: string;
  newPassword?: string;
}

export interface CreateAccountDto {
  email: string;
  displayName: string;
  role: 'HR' | 'EMPLOYEE';
}

export interface TemporaryCredentialResponse {
  userId: string;
  temporaryPassword?: string;
  expiresAt: string;
}

export interface AccountResponse {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  status: AccountStatus;
  createdAt: string;
  deactivatedAt: string | null;
}

export interface CreateTaskDto {
  title: string;
  description?: string | null;
  priority?: TaskPriority;
  dueAt?: string | null;
}

export interface TaskResponse {
  id: string;
  ownerId: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  dueAt: string | null;
  completedAt: string | null;
  isOverdue: boolean;
  createdFromActionItemId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskPageResponse {
  items: TaskResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface TaskSummaryResponse {
  TODO: number;
  IN_PROGRESS: number;
  DONE: number;
  CANCELLED: number;
}

export interface UpdateTaskDto {
  title?: string;
  description?: string | null;
  priority?: TaskPriority;
  dueAt?: string | null;
}

export interface ChangeTaskStatusDto {
  status: TaskStatus;
}

export interface RequestUploadDto {
  filename: string;
  mimeType: 'application/pdf' | 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' | 'text/plain' | 'text/markdown';
  sizeBytes: number;
}

export interface UploadTicketResponse {
  documentId: string;
  uploadUrl: string;
  expiresAt: string;
}

export interface DocumentResponse {
  id: string;
  ownerId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  isProcessing: boolean;
  failureReason: string | null;
  summary: string | null;
  keyPoints: string[] | null;
  wordCount: number | null;
  uploadedAt: string;
  readyAt: string | null;
}

export interface DocumentPageResponse {
  items: DocumentResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface DownloadUrlResponse {
  url: string;
  expiresAt: string;
}

export interface SearchHitResponse {
  entityType: 'TASK' | 'DOCUMENT';
  entityId: string;
  title: string;
  snippet: string;
  matchedBy: string[];
  score: number;
}

export interface SearchResponse {
  hits: SearchHitResponse[];
  semanticEnabled: boolean;
}
