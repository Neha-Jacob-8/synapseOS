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
