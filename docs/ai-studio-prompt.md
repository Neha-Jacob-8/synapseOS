# AI Studio build prompt

The frontend is generated in Google AI Studio, not maintained in this repo
(IMPLEMENTATION_PLAN.md §2.5). This file holds the prompt so the generation is
reproducible and reviewable, like any other build input.

**Before pasting:** attach or paste `openapi.json` from the repository root. The
prompt refers to it as the source of truth for request and response shapes; a
prompt without it produces plausible-looking clients that call the wrong fields.

**Regenerate this prompt** whenever an endpoint or capability is added — the
"what exists today" section below is the part that goes stale, and a stale
section is what makes the generator invent screens for routes that return 404.

Current as of: Phase 1 (auth, accounts, audit).

---

```
Build a production-quality admin web application called SynapseOS.

SynapseOS is an internal enterprise workspace platform for a single company.
This build covers identity and account administration only — the workspace
features (tasks, documents, meetings, search, AI assistant) are not built yet
and their API endpoints do not exist. Do not invent them.

I have attached openapi.json. It is the authoritative contract: every request
body, response shape, field name, and status code must come from it. Do not
guess field names.

================================================================
TECH STACK
================================================================
- React 18 + TypeScript, Vite
- React Router for routing
- TanStack Query for all server state (no server data in useState)
- Tailwind CSS for styling
- react-hook-form + zod for form state and validation
- lucide-react for icons
- No component library (no MUI, no Ant, no shadcn CLI). Build the ~10 primitives
  this app needs by hand so the visual language is consistent and dependency-free.

The API runs at http://localhost:3000. Put it in VITE_API_BASE_URL and read it
from there — never hardcode a URL in a component.

================================================================
AUTHENTICATION — read this section twice, it is the part most often got wrong
================================================================
The API uses a split-token scheme.

1. ACCESS TOKEN: returned in the login/refresh response body. Send it as
   `Authorization: Bearer <token>` on every request.
   Hold it in MEMORY ONLY — a module-level variable or React context.
   NEVER write it to localStorage, sessionStorage, or a cookie. This is a hard
   requirement, not a preference: localStorage is readable by any script on the
   page, which turns a minor XSS bug into stolen credentials.

2. REFRESH TOKEN: an httpOnly cookie the server sets. JavaScript cannot read it
   and must not try. The browser sends it automatically — but ONLY if every
   fetch/axios call sets `credentials: 'include'`. Set this globally in the API
   client. Forgetting it is the single most common failure: login appears to
   work and every refresh silently 401s.

3. SESSION RESTORE ON PAGE LOAD: because the access token lives in memory, a
   refresh of the browser tab loses it. On app mount, call
   POST /api/v1/auth/refresh once. If it succeeds, the user is logged in and you
   have a fresh access token. If it 401s, show the login page. Render a full-page
   loading state until this resolves — do NOT flash the login screen first.

4. REFRESH ON 401: wrap the API client in a response interceptor. On a 401 from
   any endpoint other than login/refresh:
     a. call POST /api/v1/auth/refresh
     b. if it succeeds, retry the original request once with the new token
     c. if it fails, clear the in-memory token and redirect to login
   Queue concurrent 401s so several parallel requests trigger exactly ONE
   refresh call, then all retry. Refresh tokens are single-use and rotate — the
   server treats a replayed one as a stolen token and revokes the entire
   session family, logging the user out everywhere. A naive implementation that
   fires five refreshes in parallel will log the user out.

5. Never retry a 401 more than once. No infinite loops.

================================================================
FORCED PASSWORD ROTATION
================================================================
New accounts are created with a temporary password. Their login response has
`mustChangePassword: true`.

While that flag is true, EVERY endpoint except change-password and logout
returns HTTP 412 with body code `auth.password_change_required`.

Handle it in two places:
- After login/refresh, if `mustChangePassword` is true, route to
  /change-password and block navigation anywhere else. No sidebar, no other
  routes reachable.
- As a safety net, if any response returns code `auth.password_change_required`,
  redirect to /change-password.

Branch on the `code` field in the response body, not the HTTP status. `code` is
the stable part of the contract.

================================================================
AUTHORIZATION — do not model roles as a hierarchy
================================================================
GET /api/v1/auth/me returns a `capabilities` string array. Drive ALL menu
visibility, button rendering, and route guards from that array.

Do NOT write logic like `role === 'ADMIN' || role === 'HR'` or treat Admin as a
superset of HR. In this system the two roles hold DISJOINT capability sets:

  ADMIN: hr_account:manage, account_credential:reset, org_settings:manage,
         audit_log:read
  HR:    employee_account:manage, account_credential:reset,
         employee_workspace:read
  EMPLOYEE: (none)

An Admin deliberately CANNOT read employee data, and an Admin cannot see the
employee list. Any UI written as "Admin sees everything" is wrong and will show
users buttons that 403.

Provide a `useCapability('some:capability')` hook and a `<RequireCapability>`
route wrapper built on it. Hiding a control is a UX nicety only — the server
enforces everything, so never rely on hidden UI for security.

================================================================
ERROR HANDLING
================================================================
Every error is RFC 7807 problem+json:

  { type, title, status, detail, code, instance, requestId }

Build one `ApiError` class carrying all of these and one parser used by the API
client. Show `detail` to the user. Show `requestId` in a small monospace line at
the bottom of the error UI labelled "Reference" — it correlates to server logs
and is what a user quotes in a bug report.

Map these codes to specific handling:
  auth.invalid_credentials        → inline error on the login form
  auth.password_change_required   → redirect to /change-password
  identity.email_taken            → field-level error on the email input
  identity.password_too_short
  identity.password_too_common
  identity.password_too_uniform
  identity.password_unchanged     → field-level error on the new-password input
  identity.invalid_current_password → field-level error on current password
  identity.self_lifecycle_change  → toast: an account cannot deactivate itself
  identity.not_found              → toast: account not found

Everything else: a toast with `detail` and the reference id.

================================================================
SCREENS
================================================================
Public:
  /login
    Email + password. On success, route by `mustChangePassword`: true →
    /change-password, false → /dashboard.
    One generic error message for any failed login — the API deliberately
    returns the same response for a wrong password, an unknown address, and a
    disabled account, and the UI must not undo that by guessing.

Authenticated (all inside the app shell):
  /change-password
    Fields: current password, new password, confirm new password.
    Current password is required even during a forced rotation.
    Live-validating strength meter against the real policy:
      - at least 12 characters, at most 128
      - at least 5 distinct characters
      - must not contain: password, passphrase, qwerty, letmein, welcome,
        changeme, synapseos, 123456
    Deliberately NO symbol/digit/uppercase requirement — this follows NIST
    SP 800-63B, where length beats composition rules. Say so in a short helper
    line, so it does not look like an oversight.
    Explain before submit that this signs the user out of all other devices.

  /dashboard
    Landing page. Greeting, account status, and a card grid showing which
    modules are available. Cards for Tasks, Documents, Meetings, Search and
    Assistant are rendered DISABLED with a "Coming soon" badge and a tooltip
    naming the phase. Do not link them anywhere. Do not fetch anything for them.

  /accounts   — requires hr_account:manage OR employee_account:manage
    Data table of the accounts the current user manages. Columns: name, email,
    role, status, created. Client-side search by name/email, filter by status.
    Status as a coloured pill: PENDING amber, ACTIVE green, DEACTIVATED grey.
    Row actions, each gated on capability:
      - Deactivate (confirm dialog; warn that it ends all their sessions
        immediately). Hide on the current user's own row — the API returns 412.
      - Activate (only when DEACTIVATED)
      - Reset password (confirm dialog; warn it signs that user out everywhere)
    "New account" button opens a modal: email, display name, role.
    The role select must offer only the roles the caller can create — HR for an
    Admin, Employee for an HR user. Never offer ADMIN; there is no API for it.

  Temporary-password result dialog (shared by create and reset)
    The API returns the temporary password EXACTLY ONCE and stores only a hash.
    Make this unmissable:
      - large monospace text, generous letter spacing
      - a copy button with copied-confirmation
      - the expiry as an absolute time and a relative one ("in 3 days")
      - a warning that it cannot be retrieved again and must be delivered out
        of band, never pasted into chat
      - the dialog cannot be dismissed by clicking the backdrop or pressing
        Escape — only by an explicit "I've saved this" button

  /audit   — requires audit_log:read
    Reverse-chronological table of audit entries. Columns: when (relative, with
    absolute on hover), action, actor, subject, justification.
    Actions rendered as labelled badges, with WORKSPACE_ELEVATED_ACCESS
    visually distinct — it is the entry that means one person read another
    person's data.
    Filters: by actor, by subject. Cursor pagination via the `before` query
    parameter using the last row's occurredAt. "Load more" button, not infinite
    scroll.
    A short explanatory panel at the top: this log is append-only and cannot be
    edited or deleted.

  /profile
    The current user's details from /auth/me, their capability list rendered as
    readable labels, a link to change password, and "Sign out of all devices"
    (logout with everywhere: true).

================================================================
APP SHELL
================================================================
- Fixed left sidebar: wordmark, primary nav, user menu pinned at the bottom
  showing display name, email, and role.
- Nav items filtered by capability. An employee has none, so they see only
  Dashboard and Profile — design for that case, it must not look broken or
  empty. Give it a purposeful empty state.
- Sidebar collapses to icons on tablet, becomes a slide-over drawer on mobile.
- Top bar: current page title on the left, actions on the right.
- Skip-to-content link for keyboard users.

================================================================
VISUAL DESIGN — restrained, dense, professional
================================================================
Aim for the feel of Linear or Vercel's dashboard: calm, high information
density, generous whitespace, almost no colour. This is an internal tool people
use all day, not a marketing site. Avoid gradients, glassmorphism, drop shadows
on everything, decorative illustration, and emoji.

- Typography: Inter (or the system UI stack). One weight scale: 400 body,
  500 emphasis, 600 headings. Base 14px, tabular numerals in tables.
- Colour: a neutral grey ramp for 95% of the interface. ONE accent hue used only
  for primary actions and focus rings. Semantic colours reserved for state:
  green active, amber pending, red destructive, grey inactive.
- Spacing: a 4px scale. Be consistent — inconsistent spacing is what makes an
  interface look amateur more than any other single thing.
- Borders over shadows for separation. 6px radius everywhere, applied uniformly.
- Full light AND dark theme via CSS custom properties and a `dark` class on
  <html>. Respect prefers-color-scheme, with a manual toggle that persists in
  localStorage. Every colour must be a token; no hardcoded hex in components.

Primitives to build: Button (primary/secondary/ghost/destructive, with a
loading state), Input, Select, Checkbox, Label, FormField (label + control +
error + hint), Modal, ConfirmDialog, Toast, Badge, Table, Card, Skeleton,
EmptyState, Spinner, Tooltip, DropdownMenu.

================================================================
STATES — build all four for every data view
================================================================
Loading: skeleton rows matching the real layout. No spinners for table content,
and no layout shift when data arrives.
Empty: an explanatory sentence and, where it applies, the primary action.
Error: what failed, a retry button, and the request reference id.
Success: the normal view.

Every button that triggers a request shows a loading state and is disabled while
in flight. Destructive actions always confirm first, and the confirm dialog
states the consequence in plain language ("Hema Rao will be signed out
immediately and will not be able to log in").

================================================================
ACCESSIBILITY — required, not optional
================================================================
- Every interactive element reachable and operable by keyboard.
- Visible focus ring on everything focusable. Never remove outlines without a
  replacement.
- Modals trap focus, close on Escape, and restore focus to their trigger.
- Form errors tied to inputs with aria-describedby and announced via a live
  region.
- Toasts in an aria-live="polite" region.
- Icon-only buttons carry aria-label.
- Colour is never the sole carrier of meaning — status pills have text too.
- WCAG AA contrast in both themes.

================================================================
PROJECT STRUCTURE
================================================================
src/
  api/          client.ts (fetch wrapper, interceptors, refresh queue),
                endpoints/ (one file per tag), types.ts (from openapi.json)
  auth/         AuthProvider, useAuth, useCapability, RequireAuth,
                RequireCapability
  components/   ui/ (primitives), layout/ (AppShell, Sidebar, TopBar)
  features/     accounts/, audit/, profile/, dashboard/
  lib/          formatting (dates, relative time), cn() class helper
  routes/

Rules: no `any`. Strict TypeScript. Types derived from openapi.json, not
hand-written from memory. No business logic in components — put it in hooks.
Every file under ~200 lines.

================================================================
DELIVER
================================================================
A complete, runnable Vite project: package.json, tsconfig, tailwind config,
.env.example with VITE_API_BASE_URL, and a README covering setup and the auth
model. It must run with `npm install && npm run dev` and successfully log in
against the API at http://localhost:3000.
```
