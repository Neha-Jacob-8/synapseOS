# SynapseOS — web client

React 19 + TypeScript + Vite, with TanStack Query, React Router, Tailwind CSS v4
and react-hook-form/zod. It talks to the API in [`apps/api`](../apps/api) using
the contract in [`openapi.json`](../openapi.json).

Screens: login and forced password change, dashboard, tasks, documents (upload,
detail, summary), search (with a ⌘K command palette), accounts, audit log, and
profile.

## Run locally

Start the API first (see the root [README](../README.md)). Then:

```bash
cd frontend
cp .env.example .env     # VITE_API_BASE_URL, defaults to http://localhost:3000
npm install
npm run dev              # http://localhost:5173
```

The app runs on port **5173** and the API on **3000**. Both are `localhost`, so
the refresh cookie is same-site and no HTTPS is needed locally. `5173` is already
in the API's default `CORS_ALLOWED_ORIGINS`.

## Commands

| Command | Description |
|---|---|
| `npm run dev` | Dev server on port 5173 |
| `npm run build` | Production build to `dist/` |
| `npm run preview` | Serve the production build |
| `npm run lint` | Type check |

## Layout

```
src/
  api/          HTTP client (refresh-on-401), endpoint functions, API types
  auth/         AuthProvider (session + capabilities) and the route guard
  components/   ui/ primitives, layout/ (app shell, command palette), theme
  lib/          small helpers (cn, hooks)
  routes/       one file per screen
```

The UI is generated in Google AI Studio from `openapi.json`, using the prompt in
[`docs/ai-studio-prompt.md`](../docs/ai-studio-prompt.md). If you regenerate it,
copy the fixes back into that prompt so they survive the next generation.
