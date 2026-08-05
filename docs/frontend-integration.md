# Frontend integration guide

Everything a client needs to talk to the SynapseOS API. The authority for
request and response shapes is [`openapi.json`](../openapi.json) at the
repository root; this document covers the things a schema cannot express —
sequencing, failure handling, and the handful of rules that are easy to get
wrong and expensive to debug.

The reference client lives in [`Frontend/`](../Frontend). Every mistake
described below was made by a real generated client and fixed there.

---

## 1. The token model

Two credentials with different lifetimes and different storage:

| | Where it lives | How it travels | Lifetime |
|---|---|---|---|
| **Access token** | memory only | `Authorization: Bearer <token>` | 10 minutes |
| **Refresh token** | `httpOnly` cookie | sent automatically by the browser | 14 days, rotating |

**The access token must never touch `localStorage` or `sessionStorage`.**
Anything a script can read, an XSS payload can read. Keep it in a module
variable or a React context; losing it on reload is intentional and handled by
§3.

**The refresh token is not readable by JavaScript at all.** Do not try. The
cookie is `httpOnly`, `Path=/api/v1/auth`, and the browser attaches it on its
own — but only if the request sets `credentials: 'include'`.

> Set `credentials: 'include'` **globally** on your HTTP client. Forgetting it
> is the single most common integration failure: login appears to work, and
> every refresh afterwards returns 401 with nothing obviously wrong.

---

## 2. Logging in

```http
POST /api/v1/auth/login
{ "email": "...", "password": "..." }
```

```jsonc
{
  "accessToken": "eyJ...",
  "accessTokenExpiresAt": "2026-08-05T17:10:00.000Z",
  "mustChangePassword": false,
  "user": { "id", "email", "displayName", "role", "status", "capabilities": [] }
}
```

A failure returns **401 `auth.invalid_credentials`** — the same response for a
wrong password, an unknown address, and a deactivated account. That is
deliberate: distinguishing them turns the login endpoint into a way to discover
who works here. Show one generic message and do not try to be more helpful.

---

## 3. Restoring a session on page load

The access token is in memory, so a browser reload loses it. The refresh cookie
survives, so:

1. On app mount, call `POST /api/v1/auth/refresh` **once**.
2. Success → the user is logged in and you have a fresh access token.
3. 401 → show the login screen.

Render a full-page loading state until this settles. Flashing the login screen
first and then redirecting is jarring and looks like a bug.

> **This call must be single-flight at MODULE scope, not component scope.**
>
> React StrictMode mounts components twice in development. Two bootstrap
> refreshes race on the same single-use cookie, the server correctly reads that
> as a stolen token, and it revokes the entire session family — so the app logs
> the user out on every page load and writes a `SESSION_REUSE_DETECTED` audit
> entry each time. A `useRef` guard does not help: StrictMode remounts, and the
> second mount gets fresh refs.

---

## 4. Refreshing on 401

```
request → 401 (code auth.invalid_token)
        → POST /api/v1/auth/refresh
        → retry the original request ONCE with the new token
        → if the refresh failed: clear the token, go to /login
```

Two rules, both load-bearing:

**Collapse concurrent refreshes into one.** If five requests 401 together, they
must await a single shared refresh promise. Refresh tokens rotate and are
single-use; five parallel refreshes replay a consumed token and trigger the
same family-wide revocation described above.

**Only refresh on the codes a refresh can fix** — `auth.invalid_token` and
`auth.missing_token`. Not every 401 is an expired token: `POST /auth/password`
returns 401 `identity.invalid_current_password` when the user mistypes their
password. Refreshing there re-sends the wrong password and burns a rotation for
nothing.

Never retry more than once.

---

## 5. Forced password rotation

New accounts get a temporary password, and their login response carries
`mustChangePassword: true`.

While that flag is set, **every endpoint except change-password and logout
returns 412 with code `auth.password_change_required`.**

Handle it in two places: route to the change-password screen after
login/refresh when the flag is set, and treat the code as a redirect signal
wherever it appears. Branch on `code`, not on the status — `code` is the part
of the envelope that will not change.

Completing the change returns a **new session** and revokes every other one, so
the user stays signed in on this device only.

Password rules (NIST SP 800-63B — length over composition):

- 12–128 characters
- at least 5 distinct characters
- must not contain: `password`, `passphrase`, `qwerty`, `letmein`, `welcome`,
  `changeme`, `synapseos`, `123456`

No uppercase, digit, or symbol requirement. Say so in the UI, or it reads as an
oversight.

---

## 6. Authorization: capabilities, never roles

`GET /api/v1/auth/me` returns a `capabilities` array. **Drive every piece of
conditional UI from it.**

| Role | Capabilities |
|---|---|
| `ADMIN` | `hr_account:manage`, `account_credential:reset`, `org_settings:manage`, `audit_log:read` |
| `HR` | `employee_account:manage`, `account_credential:reset`, `employee_workspace:read` |
| `EMPLOYEE` | *(none)* |

These sets are **disjoint**. Admin cannot read employee workspace data, and HR
cannot manage HR accounts. Any check shaped like `role === 'ADMIN' || ...`, or
any assumption that Admin is a superset of HR, produces buttons that 403.

Two concrete consequences:

- The create-account role selector must offer **HR** to an Admin and
  **Employee** to an HR user. Never both, never `ADMIN` — there is no endpoint
  that creates an Admin.
- An employee holds no capabilities, so their navigation is nearly empty.
  Design that state deliberately.

Hiding a control is a courtesy, not a security measure. The server enforces
everything.

---

## 7. Errors

Every failure is RFC 7807 `application/problem+json`:

```jsonc
{
  "type": "https://synapseos.internal/problems/identity.email_taken",
  "title": "An account with that email already exists",
  "status": 409,
  "detail": "An account with that email already exists",
  "code": "identity.email_taken",
  "instance": "/api/v1/accounts",
  "requestId": "a072f2b4-..."
}
```

`code` is the stable contract — branch on it. `requestId` also arrives as the
`x-request-id` response header and appears in server logs and audit entries;
surface it in error UI so a bug report can be traced to one request.

| Code | Handle as |
|---|---|
| `auth.invalid_credentials` | inline error on the login form |
| `auth.password_change_required` | redirect to change-password |
| `auth.invalid_token` / `auth.missing_token` | refresh, then retry once |
| `identity.invalid_current_password` | field error — do **not** refresh |
| `identity.email_taken` | field error on email |
| `identity.password_*` | field error on the new password |
| `identity.self_lifecycle_change` | toast: an account cannot deactivate itself |
| `identity.not_found` | toast: not found, or not yours to manage |

A cross-subject read returns **404, not 403**, on purpose: a 403 would confirm
the record exists, which makes the API an employee directory.

---

## 8. Temporary passwords

`POST /accounts` and `POST /accounts/{id}/credential-reset` return a temporary
password **exactly once**. Only a hash is stored, so it cannot be retrieved
again — a lost one needs a fresh reset.

The UI should make that unmissable: large monospace text, a copy button, the
expiry, a warning to deliver it out of band, and no dismissal except an explicit
"I've saved this" (no backdrop click, no Escape).

---

## 9. Cross-origin setup

The client is a separate origin, so:

- Its exact origin must be in `CORS_ALLOWED_ORIGINS` on the API. No wildcards —
  `Access-Control-Allow-Origin: *` is invalid with credentials, and the browser
  drops the response rather than reporting anything useful.
- **Local development:** run the client on `localhost:5173` and the API on
  `localhost:3000`. Different ports on `localhost` are same-*site*, so the
  `SameSite=Lax` cookie works with no HTTPS.
- **Hosted on another site:** the API must be served over HTTPS and
  `AUTH_COOKIE_SAMESITE` set to `none`. A `Lax` cookie is simply never sent
  cross-site — login will appear to work and every refresh will 401. The env
  schema enforces `none` in production for exactly this reason.

Authenticated responses carry `Cache-Control: no-store` and no `ETag`. Do not
add client-side caching of them.

---

## 10. What exists today

Phase 1: auth, account lifecycle, audit log. **That is all.**

Tasks (Phase 3), documents (4), search (5), meetings (6) and the AI assistant
(7–8) have no endpoints yet. Build their navigation as visibly disabled
placeholders rather than wiring them to routes that 404.

---

## Keeping this honest

`apps/api/test/contract/openapi-contract.spec.ts` runs in CI and asserts that
the server actually serves every route the spec advertises, that every operation
documented as secured rejects anonymous calls, that live responses validate
against the published schemas, and that the CORS and cookie behaviour above
holds. If this document and the API disagree, that test is what should have
caught it.
