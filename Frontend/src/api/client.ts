import type { SessionResponse } from './types';

export class ApiError extends Error {
  constructor(
    public type: string,
    public title: string,
    public status: number,
    public detail: string,
    public code: string,
    public instance: string,
    public requestId: string
  ) {
    super(detail);
    this.name = 'ApiError';
  }
}

// ---------------------------------------------------------------------------
// Access token — in memory only.
//
// Never localStorage or sessionStorage: anything readable by a script on the
// page is readable by an XSS payload. The cost is that a browser reload loses
// it, which is what `restoreSession()` below exists to handle.
// ---------------------------------------------------------------------------
let currentAccessToken: string | null = null;

export function getAccessToken() {
  return currentAccessToken;
}

export function setAccessToken(token: string | null) {
  currentAccessToken = token;
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000';

/** Endpoints that must never trigger the refresh-and-retry path. */
const AUTH_ENDPOINTS = ['/api/v1/auth/login', '/api/v1/auth/refresh'];

/**
 * The only 401s that a refresh can actually fix.
 *
 * Not every 401 means "your access token expired". `POST /auth/password`
 * returns 401 with `identity.invalid_current_password` when the user mistypes
 * their existing password — a business answer, not an authentication problem.
 * Refreshing and retrying there sends the wrong password to the server twice
 * and burns a refresh-token rotation for nothing, and since refresh tokens are
 * single-use, needless rotations are exactly what leads to reuse detection.
 *
 * These two codes are the only ones the authentication guard emits.
 */
const REFRESHABLE_CODES = ['auth.missing_token', 'auth.invalid_token'];

// ---------------------------------------------------------------------------
// Navigation handlers.
//
// The client cannot import React Router, and `window.location.href` is the
// wrong tool: a full page reload destroys the in-memory access token, so every
// redirect would cost an extra refresh round trip — and refresh tokens are
// single-use, so extra round trips are not free. AuthProvider registers real
// router navigation here at mount.
// ---------------------------------------------------------------------------
let onSessionExpired: () => void = () => {};
let onPasswordRotationRequired: () => void = () => {};

export function configureAuthHandlers(handlers: {
  onSessionExpired: () => void;
  onPasswordRotationRequired: () => void;
}) {
  onSessionExpired = handlers.onSessionExpired;
  onPasswordRotationRequired = handlers.onPasswordRotationRequired;
}

// ---------------------------------------------------------------------------
// Single-flight refresh.
//
// THIS IS THE MOST IMPORTANT CODE IN THE CLIENT.
//
// Refresh tokens are single-use and rotate on every exchange. The server treats
// a second presentation of an already-exchanged token as evidence of theft and
// responds by revoking the ENTIRE session family — including the successor it
// just issued. Verified against the running API: fire two refreshes with one
// cookie and you get 200 + 401, and the token from the 200 is dead too.
//
// So concurrent 401s must collapse into exactly one network refresh. Everyone
// else awaits the same promise.
// ---------------------------------------------------------------------------
let refreshInFlight: Promise<string> | null = null;

function refreshAccessToken(): Promise<string> {
  refreshInFlight ??= (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/v1/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error(`Refresh failed with ${response.status}`);
      }

      const session = (await response.json()) as SessionResponse;
      setAccessToken(session.accessToken);
      return session.accessToken;
    } finally {
      // Cleared so a LATER 401 can refresh again. Callers already awaiting this
      // promise keep their own reference, so clearing here is safe.
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

// ---------------------------------------------------------------------------
// Session restore on page load.
//
// Deliberately a module-level promise that is never reset, because React
// StrictMode mounts every component twice in development. Two mounts meant two
// bootstrap refreshes with the same cookie — the exact reuse pattern above —
// so the app logged the user out on every single page load, and the server
// dutifully recorded a SESSION_REUSE_DETECTED audit entry each time.
//
// One bootstrap per page load. Both StrictMode mounts await the same promise.
// ---------------------------------------------------------------------------
let restoreInFlight: Promise<SessionResponse | null> | null = null;

export function restoreSession(): Promise<SessionResponse | null> {
  restoreInFlight ??= (async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/v1/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
      });

      if (!response.ok) {
        setAccessToken(null);
        return null;
      }

      const session = (await response.json()) as SessionResponse;
      setAccessToken(session.accessToken);
      return session;
    } catch {
      // Network failure, API not running. Same outcome: no session.
      setAccessToken(null);
      return null;
    }
  })();

  return restoreInFlight;
}

async function toApiError(response: Response, endpoint: string): Promise<ApiError> {
  const contentType = response.headers.get('content-type') ?? '';
  let body: Record<string, string> | null = null;

  if (contentType.includes('json')) {
    try {
      body = await response.json();
    } catch {
      // A malformed error body must not mask the status code that matters.
    }
  }

  return new ApiError(
    body?.type ?? 'about:blank',
    body?.title ?? response.statusText,
    response.status,
    body?.detail ?? 'An unexpected error occurred.',
    body?.code ?? 'unknown_error',
    body?.instance ?? endpoint,
    // Prefer the header: it is present even when the body is not problem+json.
    response.headers.get('x-request-id') ?? body?.requestId ?? 'unknown'
  );
}

export async function apiFetch<T = unknown>(
  endpoint: string,
  options: RequestInit = {},
  /** Internal. True on the single retry that follows a successful refresh. */
  isRetry = false
): Promise<T> {
  const headers = new Headers(options.headers);

  if (currentAccessToken) {
    headers.set('Authorization', `Bearer ${currentAccessToken}`);
  }
  if (!headers.has('Content-Type') && typeof options.body === 'string') {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    ...options,
    headers,
    // Without this the refresh cookie is never sent and every refresh 401s,
    // while login still appears to work — a genuinely confusing failure.
    credentials: 'include',
    /**
     * Belt and braces with the API's `Cache-Control: no-store`.
     *
     * Two reasons. Authenticated payloads — employee lists, audit trails —
     * should never be written to the browser's disk cache where they outlive
     * the session. And a revalidated request can surface as a 304, for which
     * `response.ok` is FALSE; the branch below would then treat a good
     * response as an error, but only once something had been cached, which
     * makes it look intermittent.
     */
    cache: 'no-store',
  });

  if (response.ok) {
    return response.status === 204 ? (null as T) : ((await response.json()) as T);
  }

  const isAuthEndpoint = AUTH_ENDPOINTS.some((path) => endpoint.startsWith(path));
  const error = await toApiError(response, endpoint);

  if (
    response.status === 401 &&
    !isAuthEndpoint &&
    !isRetry &&
    REFRESHABLE_CODES.includes(error.code)
  ) {
    try {
      await refreshAccessToken();
    } catch {
      setAccessToken(null);
      onSessionExpired();
      throw error;
    }

    // `isRetry` bounds this to exactly one attempt. Without it, an endpoint
    // that 401s for a reason refresh cannot fix loops forever.
    return apiFetch<T>(endpoint, options, true);
  }

  // Safety net for the forced rotation. The primary enforcement is the route
  // guard; this catches anything that slips past it.
  if (error.code === 'auth.password_change_required') {
    onPasswordRotationRequired();
  }

  // A token-level 401 that survived the retry means the session is genuinely
  // gone. A credential-level one (wrong current password) is not — it must
  // surface as a form error and leave the user logged in.
  if (response.status === 401 && !isAuthEndpoint && REFRESHABLE_CODES.includes(error.code)) {
    setAccessToken(null);
    onSessionExpired();
  }

  throw error;
}
