/**
 * Branded identifier types.
 *
 * A raw `string` user ID is assignable to a `string` task ID, so a transposed
 * argument compiles fine and fails at runtime — or worse, queries the wrong
 * row. Branding makes those mistakes type errors at zero runtime cost.
 *
 * This matters most for `UserId`: `WorkspaceScope` carries two of them
 * (subject and actor, §3.1) and mixing them up is a security bug, not a typo.
 */

declare const brand: unique symbol;

type Brand<T, TBrand extends string> = T & { readonly [brand]: TBrand };

export type UserId = Brand<string, 'UserId'>;
export type TaskId = Brand<string, 'TaskId'>;
export type MeetingId = Brand<string, 'MeetingId'>;
export type DocumentId = Brand<string, 'DocumentId'>;
export type ActionItemId = Brand<string, 'ActionItemId'>;
export type ConversationId = Brand<string, 'ConversationId'>;
export type AuditEntryId = Brand<string, 'AuditEntryId'>;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const isUuid = (value: string): boolean => UUID_PATTERN.test(value);

/**
 * Constructors. These are deliberately unchecked casts at the type level but
 * validate shape at runtime — the boundary where an untrusted string becomes a
 * typed ID is exactly where a malformed value should be rejected.
 */
const makeIdFactory =
  <T extends string>(label: string) =>
  (value: string): T => {
    if (!isUuid(value)) {
      throw new TypeError(`Invalid ${label}: expected a UUID, received "${value}"`);
    }
    return value as T;
  };

export const UserId = makeIdFactory<UserId>('UserId');
export const TaskId = makeIdFactory<TaskId>('TaskId');
export const MeetingId = makeIdFactory<MeetingId>('MeetingId');
export const DocumentId = makeIdFactory<DocumentId>('DocumentId');
export const ActionItemId = makeIdFactory<ActionItemId>('ActionItemId');
export const ConversationId = makeIdFactory<ConversationId>('ConversationId');
export const AuditEntryId = makeIdFactory<AuditEntryId>('AuditEntryId');
