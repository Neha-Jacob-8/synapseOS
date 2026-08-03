# SynapseOS

SynapseOS is an internal enterprise workspace platform focusing on identity and account administration. This is the web client built with React 18, TypeScript, Vite, React Router, TanStack Query, and Tailwind CSS.

## Features Built (Phase 1)
- **Identity & Auth**: Split-token scheme (in-memory access token, httpOnly refresh cookie), transparent token rotation, session restore on load.
- **Forced Password Rotation**: Secure interception of `auth.password_change_required`.
- **Role-based Capabilities**: UI driven purely by disjoint capability sets (e.g. `hr_account:manage`, `audit_log:read`), not role hierarchies.
- **Dashboard**: Empty states and disabled "Coming soon" modules.
- **Accounts Administration**: Data table with real-time search and status filtering, capabilities for HR and Employee account provisioning, and temporary password issuance.
- **Audit Log**: Immutable, reverse-chronological event table tracking all lifecycle events and workspace elevated access, featuring cursor pagination.
- **Visual Design**: High information density, neutral gray ramp, 6px border radii, fully responsive, and accessible (WCAG AA). Complete dark mode support.

## Architecture

- **No Component Library**: A tailored, dependency-free UI primitive system (`src/components/ui`) with custom Dialogs, Toasts, Badges, Tables, Inputs, and more.
- **Error Handling**: Full support for RFC 7807 `application/problem+json` formatted API errors via the `ApiError` mapping in `client.ts`.
- **Secure State**: Authentication tokens are kept entirely in memory via the API client. No local storage XSS vulnerabilities exist for session storage.

## Setup Instructions

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Environment Variables:**
   Ensure your `.env.example` configurations match your setup, particularly `VITE_API_BASE_URL` pointing to the locally hosted API (defaults to `http://localhost:3000`).

3. **Start the development server:**
   ```bash
   npm run dev
   ```

## Development Commands
- `npm run dev`: Starts the local dev server.
- `npm run build`: Compiles for production.
- `npm run lint`: Validates code quality and TypeScript types.
