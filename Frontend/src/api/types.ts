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
  role: 'ADMIN' | 'HR' | 'EMPLOYEE';
  status: 'PENDING' | 'ACTIVE' | 'DEACTIVATED';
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
  role: 'ADMIN' | 'HR' | 'EMPLOYEE';
  status: 'PENDING' | 'ACTIVE' | 'DEACTIVATED';
  createdAt: string;
  deactivatedAt: string | null;
}

// ── Tasks (Phase 3) ─────────────────────────────────────────────────────────

export const TASK_STATUSES = ['TODO', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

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

export type TaskSummaryResponse = Record<TaskStatus, number>;

export interface CreateTaskDto {
  title: string;
  description?: string | null;
  priority?: TaskPriority;
  dueAt?: string | null;
}

export interface UpdateTaskDto {
  title?: string;
  description?: string | null;
  priority?: TaskPriority;
  dueAt?: string | null;
}

/**
 * Query parameters for a scoped list.
 *
 * `subjectUserId` is what lets HR read an employee's tasks. It is read by the
 * server's scope guard, and every elevated read writes an audit entry before
 * any row comes back.
 */
export interface ListTasksQuery {
  status?: TaskStatus[];
  priority?: TaskPriority[];
  overdueOnly?: boolean;
  search?: string;
  sortBy?: 'dueAt' | 'priority' | 'createdAt' | 'updatedAt' | 'title';
  direction?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  subjectUserId?: string;
  justification?: string;
}
