# AI Studio build prompt

The frontend is generated in Google AI Studio, not maintained here
(IMPLEMENTATION_PLAN.md §2.5). This file holds the prompt so generation is
reproducible and the decisions are reviewable, like any other build input.

**Before pasting:** attach `openapi.json` from the repository root. It is the
authoritative contract — request and response shapes, status codes, every
field name — and a CI contract test proves it matches the running server.

**Why this file keeps growing.** Section 9 is a list of bugs a previous
generation actually shipped. Regeneration loses hand-fixes, so every fix has to
live *here* or it gets rebuilt into the same defect. Do not trim it.

Current as of: Phase 5 — auth, accounts, audit, tasks, documents, search
(23 endpoints).

---

```
Build a production-quality web application called SynapseOS: an internal
enterprise workspace platform for a single company.

I have attached openapi.json. It is the authoritative contract. Every request
body, response shape, field name and status code must come from it. Do not
guess field names, and do not invent endpoints — if it is not in the spec, it
does not exist.

================================================================
TECH STACK
================================================================
- React 19 + TypeScript, Vite
- React Router for routing
- TanStack Query for ALL server state (no server data in useState)
- Tailwind CSS v4 for styling
- react-hook-form + zod for forms
- motion (framer-motion) for transitions — used with restraint, see §7
- lucide-react for icons
- cmdk for the command palette
- No component library. Build the primitives by hand so the visual language is
  consistent and there is no dependency fighting the design.

API base URL from VITE_API_BASE_URL (default http://localhost:3000).
Dev server on port 5173 — NOT 3000, which is the API.

================================================================
1. AUTHENTICATION — the section most often got wrong
================================================================
Two credentials with different lifetimes:

  ACCESS TOKEN  — returned in the login/refresh body. Send as
                  `Authorization: Bearer <token>`. Hold in MEMORY ONLY:
                  a module variable or React context. NEVER localStorage or
                  sessionStorage — anything a script can read, an XSS payload
                  can read.

  REFRESH TOKEN — an httpOnly cookie. JavaScript cannot read it; do not try.
                  The browser sends it automatically, but ONLY if the request
                  sets `credentials: 'include'`.

Set `credentials: 'include'` GLOBALLY on the HTTP client. Forgetting it is the
most common failure: login appears to work and every refresh afterwards 401s.

--- Session restore on page load ---
The access token is in memory, so a reload loses it. The refresh cookie
survives. On app mount, call POST /api/v1/auth/refresh once; success means
logged in, 401 means show login. Render a full-page loader until it settles —
do not flash the login screen first.

*** THIS CALL MUST BE SINGLE-FLIGHT AT MODULE SCOPE. ***
Store the promise in a module-level variable, NOT in a ref, NOT in state.
React StrictMode mounts components twice in development. Two bootstrap
refreshes racing on the same single-use cookie is read by the server as a
stolen token: it revokes the entire session family, so the app logs the user
out on every single page load and writes a security audit entry each time.
A useRef guard does NOT help — StrictMode remounts, and the second mount gets
a fresh ref.

--- Refresh on 401 ---
  request → 401 → refresh → retry the original request ONCE → on failure,
  clear the token and go to /login

Two rules:

  (a) COLLAPSE CONCURRENT REFRESHES. If five requests 401 together they must
      await ONE shared promise. Refresh tokens rotate and are single-use;
      five parallel refreshes replay a consumed token and trigger the same
      family-wide revocation.

  (b) ONLY REFRESH ON CODES A REFRESH CAN FIX — `auth.invalid_token` and
      `auth.missing_token`. Not every 401 means an expired token:
      POST /auth/password returns 401 `identity.invalid_current_password`
      when the user mistypes. Refreshing there re-sends the wrong password
      and burns a refresh token for nothing.

Never retry more than once.

--- Forced password rotation ---
New accounts get a temporary password; login returns
`mustChangePassword: true`. While set, EVERY endpoint except change-password
and logout returns 412 with code `auth.password_change_required`.

Route to /change-password after login/refresh when the flag is set, and treat
that code as a redirect signal anywhere it appears. Branch on `code`, never on
the HTTP status.

Password rules (NIST SP 800-63B — length over composition):
  - 12–128 characters
  - at least 5 distinct characters
  - must not contain: password, passphrase, qwerty, letmein, welcome,
    changeme, synapseos, 123456
No uppercase/digit/symbol requirement. Say so in the UI or it reads as a bug.

================================================================
2. AUTHORIZATION — capabilities, never role names
================================================================
GET /api/v1/auth/me returns a `capabilities` array. Drive ALL conditional UI
from it.

  ADMIN     hr_account:manage, account_credential:reset,
            org_settings:manage, audit_log:read
  HR        employee_account:manage, account_credential:reset,
            employee_workspace:read
  EMPLOYEE  (none)

These sets are DISJOINT. Admin cannot read employee workspace data; HR cannot
manage HR accounts. Any check like `role === 'ADMIN' || ...`, or any assumption
that Admin is a superset of HR, renders buttons that 403.

Concretely:
  - The create-account role selector offers HR to an Admin and Employee to an
    HR user. Never both. Never ADMIN — no endpoint creates one.
  - An employee holds NO capabilities, so their nav is short. Design that
    state deliberately; it is the most common user.

Tasks, documents and search are NOT capability-gated — they are personal
workspace data and every user has their own. Gating them would lock employees
out of their own work.

Hiding a control is courtesy, not security. The server enforces everything.

================================================================
3. ERRORS
================================================================
Every failure is RFC 7807 application/problem+json:

  { type, title, status, detail, code, instance, requestId }

Build one ApiError class and one parser. Show `detail`. Show `requestId` in a
small monospace line labelled "Reference" — it appears in server logs and
audit entries, and it is what makes a bug report traceable.

Branch on `code`:
  auth.invalid_credentials          → inline error on the login form
  auth.password_change_required     → redirect to /change-password
  auth.invalid_token/missing_token  → refresh, retry once
  identity.invalid_current_password → field error; do NOT refresh
  identity.email_taken              → field error on email
  identity.password_*               → field error on new password
  identity.self_lifecycle_change    → toast: cannot deactivate yourself
  tasks.invalid_transition          → toast: that status change is not allowed
  tasks.status_unchanged            → ignore silently, it is already that
  documents.upload_missing          → toast: upload did not complete, retry
  documents.already_uploaded        → ignore, it is already processing
  documents.too_large /
  documents.unsupported_type        → inline error on the upload control
  *.not_found                       → toast, and refresh the list

A cross-user read returns 404, never 403 — deliberately, so the API cannot be
used to discover what exists. Treat 404 as "not found", not "forbidden".

================================================================
4. SCREENS
================================================================
PUBLIC
  /login — email + password. ONE generic error for any failure; the API
  returns the same response for wrong password, unknown address and disabled
  account, and the UI must not undo that.

AUTHENTICATED (inside the app shell)

  /change-password
    Current password required even during a forced rotation. Live strength
    meter against the real rules above. Warn that it signs the user out of
    all other devices.

  /dashboard
    One request, GET /dashboard (a precomputed read model): overdue / due
    this week / open / done-this-week counts, upcoming tasks, recent meetings
    (with undecided action items) and documents, and anything failed or still
    processing. GET /dashboard/recommendations loads separately — it can take
    a few seconds — and shows up to three suggested tasks, clearly labelled as
    suggestions.

  /meetings, /meetings/:id
    Upload a recording (same reserve → PUT → confirm flow as documents), then
    poll while `isProcessing`. Detail shows summary, key points, a transcript
    with clickable timestamps that seek the recording, and action items to
    accept (optionally editing the task first) or discard. Accepting always
    creates the task in the current workspace — say so next to the button.

  /assistant, /assistant/:conversationId
    Chat over POST /assistant/chat/stream (Server-Sent Events, via fetch).
    Show "asking the meetings specialist…" progress, citations as links to
    the source records, and proposed changes as cards with Confirm / Cancel.
    Never present a proposal as done.

  HR elevated access
    From Accounts, "Open workspace" asks for a reason, then every
    workspace-scoped request carries `subjectUserId` and `justification`.
    A banner that cannot be dismissed names whose workspace is open, with
    "Return to my workspace".

  /tasks
    List with search, status filter, sort. Inline checkbox to complete/reopen.
    Create and edit in one modal. Status moves and delete via a row menu.
    Priority and overdue as badges. See §5 for the interactions that matter.

  /documents
    Upload, list, detail. This is the most interesting screen — see §5.

  /search
    Unified search across tasks and documents. See §5.

  /accounts — requires hr_account:manage OR employee_account:manage
    Table of the accounts you manage: name, email, role, status, created.
    Row actions gated on capability: deactivate (confirm; warn it ends their
    sessions immediately), activate, reset password. Hide deactivate on your
    own row — the API returns 412.
    "New account" modal; role selector per §2.

  Temporary-password dialog (shared by create and reset)
    The API returns it EXACTLY ONCE and stores only a hash. Make that
    unmissable: large monospace, generous letter spacing, copy button with
    confirmation, expiry shown absolutely and relatively, a warning to deliver
    it out of band. NOT dismissible by backdrop click or Escape — only by an
    explicit "I've saved this".

  /audit — requires audit_log:read
    Reverse-chronological table. Actions as labelled badges, with
    WORKSPACE_ELEVATED_ACCESS visually distinct — it means one person read
    another person's data. Filter by actor and subject. Cursor pagination via
    `before`, "Load more", not infinite scroll. A short panel stating the log
    is append-only and cannot be edited.

  /profile
    Details from /auth/me, capabilities as readable labels, change password,
    and "Sign out of all devices".

================================================================
5. THE INTERACTIONS THAT MAKE THIS FEEL BUILT, NOT GENERATED
================================================================
These are the difference between a CRUD form and a product. Implement them
properly rather than approximating.

--- COMMAND PALETTE (⌘K / Ctrl+K) ---
Global, available on every authenticated screen. This is the flagship
interaction and it showcases the hybrid search the backend does.
  - Debounced 250ms, hits GET /search?q=
  - Results grouped by type with an icon each; Enter navigates
  - Renders the API's `snippet`, which contains <mark> around matched terms.
    RENDER THE HIGHLIGHT, but sanitise: allow <mark> only, escape everything
    else. Never dangerouslySetInnerHTML on raw API text.
  - Show a small "keyword + semantic" indicator when a hit's `matchedBy` has
    both — that means both retrievers agreed, which is the strongest signal.
  - When `semanticEnabled` is false, say "keyword only" quietly in the footer.
    It changes what "no results" means.
  - Also offers static actions: New task, Upload document, Go to Accounts.
  - Arrow keys navigate, Escape closes, focus returns to where it was.

--- DOCUMENT UPLOAD (the three-step dance) ---
The API never receives the file. Follow this exactly:
  1. POST /documents/upload-url  { filename, mimeType, sizeBytes }
     → { documentId, uploadUrl, expiresAt }
  2. PUT the file to `uploadUrl` DIRECTLY.
     Headers: Content-Type and Content-Length matching what you declared.
     NO Authorization header — the signature is the authorization.
     Use XMLHttpRequest, not fetch, so you get upload progress events.
  3. POST /documents/{id}/confirm

  UI: drag-and-drop zone with a hover state, plus a file picker fallback.
  Per-file progress bar during step 2. Validate type and size client-side
  BEFORE step 1 (accepted: PDF, DOCX, TXT, MD; max 50 MB) so the user gets an
  instant answer, but treat the server's rejection as authoritative.

--- LIVE PROCESSING STATUS ---
After confirm, the document moves AWAITING_UPLOAD → EXTRACTING → SUMMARISING
→ READY, or to FAILED_EXTRACTION / FAILED_SUMMARY.
  - Poll GET /documents/{id} every 2s while `isProcessing` is true. STOP
    polling when it is false. Do not poll forever, and do not poll documents
    that are already READY.
  - Show the stage as a labelled progress indicator, not a generic spinner —
    "Extracting text…" then "Summarising…" is far more reassuring.
  - On failure show `failureReason` verbatim (it is written to be shown) and
    offer a Retry button → POST /documents/{id}/retry.
  - When READY, animate the summary and key points in.

--- DOCUMENT DETAIL ---
Filename, size, upload date, word count. The summary as prose, key points as
a list. A Download button → GET /documents/{id}/download-url, then navigate to
the returned URL. Treat that URL as a credential: do not log it, do not put it
in the address bar history, do not render it as visible text.

--- SEARCH PAGE ---
Fuller version of the palette. Type filter as segmented control
(All / Tasks / Documents), result count, highlighted snippets, and an empty
state that distinguishes "no matches" from "nothing indexed yet".

--- OPTIMISTIC UPDATES ---
Completing a task should feel instant. Use TanStack Query's optimistic update
with rollback on error — update the cache, fire the mutation, revert and toast
if it fails. Apply to: task complete/reopen, task status changes.
Do NOT apply to deletes or anything creating a temporary password.

--- ELSEWHERE ---
  - Every destructive action confirms, and the dialog states the consequence
    in plain language ("Hema Rao will be signed out immediately").
  - Every request-triggering button shows a loading state and disables while
    in flight.
  - Keyboard: ⌘K palette, / focuses search, Escape closes any overlay.
  - Toasts for background outcomes; inline errors for form problems. Never a
    toast for something the user is looking at.

================================================================
6. STATES — build all four for every data view
================================================================
Loading  skeletons matching the real layout, no layout shift on arrival.
Empty    explain, and offer the primary action where one exists. Distinguish
         "nothing here yet" from "nothing matches your filters".
Error    what failed, a Retry button, and the request reference id.
Success  the normal view.

================================================================
7. VISUAL DESIGN
================================================================
Aim for Linear or Vercel's dashboard: calm, dense, generous whitespace, almost
no colour. This is an internal tool people use all day, not a landing page.
No gradients, no glassmorphism, no shadows on everything, no decorative
illustration, no emoji.

  Typography  Inter or the system UI stack. 400 body, 500 emphasis,
              600 headings. Base 14px. Tabular numerals in tables.
  Colour      A neutral grey ramp for 95% of the interface. ONE accent hue,
              used only for primary actions and focus rings. Semantic colour
              reserved for state: green active, amber pending, red
              destructive, grey inactive.
  Spacing     A 4px scale, applied consistently. Inconsistent spacing is what
              makes an interface look amateur more than anything else.
  Separation  Borders, not shadows. 6px radius, uniformly.
  Motion      Short and functional: 150–200ms, ease-out. Animate entrances and
              layout changes, never anything the user is waiting on. If it
              draws attention to itself, remove it. Respect
              prefers-reduced-motion.

Full light AND dark theme, with a toggle that persists.

*** TAILWIND v4 TOKEN RULES — GET THIS WRONG AND NOTHING IS STYLED ***
In Tailwind v4, a token declared as `--color-x` inside `@theme` is what
generates `bg-x`, `text-x`, `border-x`, `ring-x`. A CSS variable declared
anywhere else generates NOTHING, and the class is dropped silently — no build
error, no console warning, just missing style.

  - EVERY colour a component uses must be declared in `@theme` as `--color-*`.
  - Reference it WITHOUT the `color-` prefix: `--color-accent` → `bg-accent`.
    Writing `bg-color-accent` produces nothing.
  - For per-theme values, point the theme token at a second variable:
      @theme { --color-bg-card: var(--bg-card); }
      :root { --bg-card: #fff; }  .dark { --bg-card: #111827; }
  - Class-based dark mode needs an explicit variant, or `dark:` utilities
    follow the OS while your variables follow the toggle:
      @custom-variant dark (&:where(.dark, .dark *));
  - Check contrast in BOTH themes. Muted grey that passes on white often
    fails AA on a card.

================================================================
8. PROJECT STRUCTURE
================================================================
src/
  api/        client.ts (fetch wrapper, single-flight refresh, interceptors),
              endpoints/ (one per tag), types.ts (derived from openapi.json)
  auth/       AuthProvider, useAuth, useCapability, RequireAuth,
              RequireCapability
  components/ ui/ (primitives), layout/ (AppShell, Sidebar, TopBar),
              CommandPalette
  features/   tasks/, documents/, search/, accounts/, audit/, profile/,
              dashboard/
  lib/        formatting (dates, relative time, file sizes), cn()
  routes/

Strict TypeScript, no `any`. Types derived from openapi.json, not written from
memory. No business logic in components — put it in hooks. Files under ~200
lines.

================================================================
9. BUGS A PREVIOUS GENERATION SHIPPED — do not repeat these
================================================================
Each of these was silent: no error, no warning, just wrong.

 1. Bootstrap refresh guarded with useRef instead of a module-level promise.
    StrictMode double-mount → server saw token reuse → logged out every load.
 2. Concurrent 401s each firing their own refresh. Same outcome.
 3. Refresh-and-retry on every 401, including wrong-password. Re-sent the bad
    password and burned a refresh token.
 4. A Badge component that destructured `children` out of props and then
    rendered a SELF-CLOSING span. Every badge in the app was empty — blank
    status columns, invisible "Coming soon" markers. If you destructure
    `children`, you must render it explicitly.
 5. Dropdown menus positioned `absolute` inside a table wrapped in
    `overflow-auto`. An ancestor with non-visible overflow CLIPS absolutely
    positioned descendants, and z-index does not help. Every row action was
    invisible and unreachable. Portal menus and popovers to document.body
    with fixed positioning.
 6. A Modal that returned `null` while open, removing a `<dialog>` from the
    DOM instead of calling close(). That can leave the document inert and the
    whole page unclickable. Keep the dialog mounted; use showModal()/close().
 7. Colour classes referencing variables not declared in `@theme`. See §7.
    The primary button had no background — white text on white.
 8. `?status=TODO` sent as a single value failing an array validator. Express
    yields a string for one value and an array for several; normalise both.

================================================================
10. ACCESSIBILITY — required
================================================================
  - Everything interactive reachable and operable by keyboard.
  - Visible focus ring on everything focusable; never remove an outline
    without replacing it.
  - Modals and the palette trap focus, close on Escape, restore focus to the
    trigger.
  - Form errors tied to inputs via aria-describedby, announced in a live
    region.
  - Toasts in aria-live="polite".
  - Icon-only buttons carry aria-label.
  - Colour is never the only carrier of meaning — status pills have text.
  - Disabled cards use aria-disabled, not just dimming.
  - WCAG AA contrast in both themes.

================================================================
11. DELIVER
================================================================
A complete runnable Vite project: package.json, tsconfig, tailwind config,
.env.example with VITE_API_BASE_URL, and a README covering setup and the auth
model. `npm install && npm run dev` must start on port 5173 and log in
successfully against the API at http://localhost:3000.
```
