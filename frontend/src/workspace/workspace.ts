/**
 * Which workspace the app is showing.
 *
 * Normally your own. HR can open an employee's workspace for a stated reason;
 * the API audits every request made that way. While elevated, every
 * workspace-scoped request carries `subjectUserId` and `justification` (added
 * by the API client, so no screen can forget), and the shell shows a
 * persistent banner.
 *
 * Held in sessionStorage: survives a reload, ends with the tab, and never
 * leaks into another tab where the same person is working as themselves.
 */

export interface ElevatedWorkspace {
  readonly subjectUserId: string;
  readonly subjectName: string;
  readonly justification: string;
}

const KEY = 'synapse-elevated-workspace';
const listeners = new Set<() => void>();

let current: ElevatedWorkspace | null = (() => {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as ElevatedWorkspace);
  } catch {
    return null;
  }
})();

export const getElevatedWorkspace = (): ElevatedWorkspace | null => current;

export const setElevatedWorkspace = (next: ElevatedWorkspace | null): void => {
  current = next;
  if (next === null) sessionStorage.removeItem(KEY);
  else sessionStorage.setItem(KEY, JSON.stringify(next));
  listeners.forEach((listener) => listener());
};

export const subscribeToWorkspace = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** API paths that read or write a workspace, and so accept a subject. */
const SCOPED = /^\/api\/v1\/(tasks|documents|meetings|search|dashboard|assistant(?!\/usage))(\/|\?|$)/;

export const isWorkspaceScoped = (url: string | undefined): boolean => url !== undefined && SCOPED.test(url);

/** The query parameters an elevated request must carry. */
export const scopeParams = (): Record<string, string> =>
  current === null ? {} : { subjectUserId: current.subjectUserId, justification: current.justification };
