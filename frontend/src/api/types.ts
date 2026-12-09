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
  action: 'WORKSPACE_ELEVATED_ACCESS' | 'ACCOUNT_CREATED' | 'ACCOUNT_ACTIVATED' | 'ACCOUNT_DEACTIVATED' | 'CREDENTIAL_RESET' | 'PASSWORD_CHANGED' | 'SESSION_REUSE_DETECTED' | 'TASK_REASSIGNED';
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

export interface AgentUsageResponse {
  agent: string;
  runs: number;
  failures: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  averageDurationMs: number;
}

export interface AssistantUsageResponse {
  days: number;
  turns: number;
  averageDelegationsPerTurn: number;
  agents: AgentUsageResponse[];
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

// ── Meetings (Phase 6) ──────────────────────────────────────────────────────
export type MeetingStatus =
  | 'AWAITING_UPLOAD'
  | 'TRANSCRIBING'
  | 'SUMMARISING'
  | 'READY'
  | 'FAILED_TRANSCRIPTION'
  | 'FAILED_SUMMARY';

export interface MeetingResponse {
  id: string;
  ownerId: string;
  title: string;
  recordedAt: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: MeetingStatus;
  isProcessing: boolean;
  failureReason: string | null;
  languageHint: string | null;
  detectedLanguage: string | null;
  durationMs: number | null;
  segmentCount: number | null;
  hasTranscript: boolean;
  summary: string | null;
  keyPoints: string[] | null;
  uploadedAt: string;
  transcribedAt: string | null;
  summarisedAt: string | null;
  transcriptEditedAt: string | null;
  /** The transcript was corrected after the summary was written. */
  summaryOutdated: boolean;
}

export interface MeetingPageResponse {
  items: MeetingResponse[];
  total: number;
  limit: number;
  offset: number;
}

export interface MeetingUploadTicketResponse {
  meetingId: string;
  uploadUrl: string;
  expiresAt: string;
}

export interface TranscriptSegmentResponse {
  position: number;
  startMs: number;
  endMs: number;
  speaker: string | null;
  text: string;
  edited: boolean;
  originalText: string | null;
  editedAt: string | null;
}

export interface TranscriptResponse {
  meetingId: string;
  detectedLanguage: string | null;
  durationMs: number | null;
  segments: TranscriptSegmentResponse[];
}

export type ActionItemStatus = 'PROPOSED' | 'ACCEPTED' | 'DISCARDED';

export interface ActionItemResponse {
  id: string;
  meetingId: string;
  position: number;
  description: string;
  assigneeName: string | null;
  dueHint: string | null;
  sourceStartMs: number | null;
  status: ActionItemStatus;
  taskId: string | null;
  resolvedAt: string | null;
}

export interface AcceptActionItemDto {
  title?: string;
  description?: string | null;
  priority?: TaskPriority;
  dueAt?: string | null;
}

// ── Assistant (Phase 8) ─────────────────────────────────────────────────────
export interface CitationResponse {
  type: 'TASK' | 'MEETING' | 'DOCUMENT';
  id: string;
  title: string;
}

export interface DelegationResponse {
  agent: 'task' | 'meeting' | 'document' | 'search';
  query: string;
  ok: boolean;
  durationMs: number;
}

export interface ChatMessageResponse {
  id: string;
  role: 'USER' | 'ASSISTANT';
  content: string;
  citations: CitationResponse[];
  delegations: DelegationResponse[];
  createdAt: string;
}

export type PendingActionStatus = 'PENDING' | 'CONFIRMED' | 'CANCELLED' | 'FAILED';

export interface PendingActionResponse {
  id: string;
  kind: 'create_task' | 'update_task_priority' | 'complete_task';
  summary: string;
  status: PendingActionStatus;
  result: { taskId?: string; error?: string } | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface ChatTurnResponse {
  conversationId: string;
  reply: ChatMessageResponse;
  pendingActions: PendingActionResponse[];
}

export interface ConversationResponse {
  id: string;
  title: string;
  subjectUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationDetailResponse {
  conversation: ConversationResponse;
  messages: ChatMessageResponse[];
  pendingActions: PendingActionResponse[];
}

// ── Dashboard (Phase 9) ─────────────────────────────────────────────────────
export interface DashboardResponse {
  tasks: {
    open: number;
    inProgress: number;
    overdue: number;
    dueToday: number;
    dueThisWeek: number;
    completedThisWeek: number;
  };
  upcomingTasks: Array<{
    id: string;
    title: string;
    status: 'TODO' | 'IN_PROGRESS';
    priority: TaskPriority;
    dueAt: string | null;
    overdue: boolean;
  }>;
  recentMeetings: Array<{ id: string; title: string; status: MeetingStatus; heldAt: string; undecidedActionItems: number }>;
  recentDocuments: Array<{ id: string; filename: string; status: DocumentStatus; uploadedAt: string }>;
  undecidedActionItems: number;
  processing: { documents: number; meetings: number };
  failed: { documents: number; meetings: number };
  refreshedAt: string;
}

export interface RecommendationsResponse {
  status: 'ready' | 'empty' | 'unavailable';
  items: Array<{ taskId: string; title: string; reason: string }>;
  generatedAt: string | null;
  cached: boolean;
}
