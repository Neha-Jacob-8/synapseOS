import { API_BASE, AppError, getAccessToken, refreshSession } from '../api/client';
import { ChatTurnResponse } from '../api/types';
import { scopeParams } from '../workspace/workspace';

export type ChatStreamEvent =
  | { type: 'conversation'; conversationId: string }
  | { type: 'delegation_started'; agent: string; query: string }
  | { type: 'delegation_finished'; agent: string; ok: boolean; durationMs: number }
  | { type: 'reply'; turn: ChatTurnResponse }
  | { type: 'error'; code: string; detail: string };

/**
 * POST /assistant/chat/stream and deliver its Server-Sent Events.
 *
 * fetch rather than EventSource (which is GET-only) or axios (which cannot
 * read a stream in the browser). It mirrors the axios client: same bearer
 * token, same elevated-access parameters, one refresh-and-retry on a 401.
 * Errors raised before the stream opens (404, 429, 503) come back as a normal
 * problem response and are thrown as AppError.
 */
export const streamChat = async (
  message: string,
  conversationId: string | undefined,
  onEvent: (event: ChatStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> => {
  const url = new URL(`${API_BASE}/api/v1/assistant/chat/stream`);
  for (const [key, value] of Object.entries(scopeParams())) url.searchParams.set(key, value);

  const send = (token: string | null) =>
    fetch(url, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ message, ...(conversationId ? { conversationId } : {}) }),
      signal,
    });

  let response = await send(getAccessToken());
  if (response.status === 401) {
    const session = await refreshSession();
    response = await send(session.accessToken);
  }
  if (!response.ok || response.body === null) {
    const problem = await response.json().catch(() => ({ status: response.status, detail: 'The assistant is unavailable.' }));
    throw new AppError(problem);
  }

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const event = /^event: (.+)$/m.exec(frame)?.[1];
      const data = /^data: (.*)$/m.exec(frame)?.[1];
      if (event === undefined || data === undefined) continue;
      const payload = JSON.parse(data);
      if (event === 'reply') onEvent({ type: 'reply', turn: payload as ChatTurnResponse });
      else onEvent({ type: event, ...payload } as ChatStreamEvent);
    }
  }
};
