# AGENTS.md — KindleFlow

Repo-level instructions for coding agents. Read this before doing anything
involving the NAS or production data.

## Auth

KindleFlow signs browsers in with **native Plex sign-in, owner only**. It
uses the plex.tv PIN flow (`/login` → app.plex.tv → `/auth/plex/callback`),
which also works from an installed iOS PWA.

- Only the Plex account whose verified numeric ID equals
  `PLEX_OWNER_ACCOUNT_ID` is admitted. Everyone else gets a 403 page and no
  session. Managed/guest Plex profiles are rejected.
- Fail closed: with `PLEX_OWNER_ACCOUNT_ID` unset, sign-in returns 503 and no
  browser session validates (PATs and OPDS keep working). A malformed
  `PLEX_OWNER_ACCOUNT_ID` or `PLEX_OWNER_EMAIL` refuses to start.
- Account linking: the first owner sign-in binds the Plex ID to the existing
  user whose email matches the verified Plex email, else to the user named by
  `PLEX_OWNER_EMAIL`. A new user is created only when the database has no
  users. The binding is stored in `users.plex_account_id`; later sign-ins
  match by Plex ID, not email.
- Sessions: `kf_session` cookie (HttpOnly, SameSite=Lax, `Secure` unless
  `COOKIE_SECURE=false`; defaults to `true` for an https `APP_BASE_URL`) backed
  by hashed rows in `sessions`, sliding TTL `SESSION_TTL_DAYS` (default 180).
  A session only validates while its user is bound to the configured owner ID.
  `POST /api/auth/logout` signs out.
- `X-Auth-Request-*` headers are **ignored**. Header-trust auth and
  `pwa-auth-bridge` are retired; Caddy proxies straight to the app.
- `Authorization: Bearer kf_pat_*` PATs still work end-to-end for CLI and
  MCP. They're issued from the web UI (Settings → API tokens) once signed in.
- OPDS uses URL path tokens (`/opds/:token/...`).
- Public without auth: `/login`, `/auth/plex/*`, `/assets/*`, `/logo.svg`,
  `/manifest.webmanifest`, `/sw.js`, and the SPA shell.

For local dev, set `AUTH_DEV_BYPASS=true` and `NODE_ENV=development`. The
app then treats every unauthenticated request as `AUTH_DEV_EMAIL`
(default `dev@kindleflow.local`). `loadConfig` refuses to start if
`AUTH_DEV_BYPASS=true` is combined with `NODE_ENV=production`.

## Deployment

KindleFlow deploys via **GHCR + Watchtower**. Pushes to `main` publish
`ghcr.io/tjegbejimba/kindleflow:latest`; the NAS compose file pulls that image
and Watchtower is allowed to update the container.

The NAS compose/runtime directory is still `/volume2/docker/projects/kindleflow/`
for continuity with the existing `.env`, `data/`, and `tailscale/state/`
locations. Treat it as a production runtime directory, not a source checkout.

Standard deploy flow:

1. `git push origin main` from the developer machine.
2. Wait for the `Release image` GitHub Actions workflow to publish the GHCR
   image.
3. Let Watchtower update it on the normal schedule, or SSH in for an immediate
   deploy:
   `cd /volume2/docker/projects/kindleflow && sudo /usr/local/bin/docker compose pull kindleflow && sudo /usr/local/bin/docker compose up -d kindleflow`.
4. Verify with `curl -sSk https://kindleflow.tail217062.ts.net/api/config` and
   `curl -sSkI https://kindleflow.tjegbejimba.com/`.

The Tailscale sidecar (`tailscale-kindleflow`) is authenticated via persisted
state in `tailscale/state/`; it does not need `TS_AUTHKEY` set for restarts.

## ⚠️ Do not destroy `.env` or `data/` on the NAS

The NAS runtime directory contains **untracked-but-critical** files that are
*not* in git:

- `.env` — SMTP credentials, `PLEX_OWNER_ACCOUNT_ID`, `SUBSTACK_COOKIE`,
  `APP_BASE_URL`, `PORT=3060`, etc. **There is no backup.** If this file is
  deleted, Kindle delivery stops working until the user re-pastes the secrets
  by hand.
- `data/` — SQLite DB (`kindleflow.sqlite`) and generated EPUBs/PDFs. Losing
  this wipes every user account and delivery history.
- `tailscale/state/` — Tailscale node identity. Losing it forces re-auth of
  the sidecar with a fresh `TS_AUTHKEY`.

### Rules for touching the NAS runtime directory

1. Do not sync the source tree as the normal deploy path. Code deploys by GHCR
   image now.
2. **Never use `rsync --delete`** against
   `/volume2/docker/projects/kindleflow/` or any NAS bind-mount directory. It
   can silently remove `.env`, `data/`, `tailscale/state/`, and other
   production-only state.
3. If you need to update compose/config on the NAS, copy only the intended file
   and preserve `.env`, `data/`, and `tailscale/state/`.
4. Before any destructive cleanup, run with `--dry-run` first and read the
   output. If anything outside the intended file set would be touched, stop.

## SSH / docker on the NAS

- SSH as `tjegbejimba@100.104.13.117` (key auth). `admin@` has no key access.
- Docker requires the full path: `sudo /usr/local/bin/docker ...`.
- Compose files live at `/volume2/docker/projects/<app>-compose/` for most
  apps; KindleFlow remains at `/volume2/docker/projects/kindleflow/` to
  preserve its existing production data layout.

## Local development

- `npm test` — vitest suite (must stay green).
- `npm run build` — `tsc --noEmit && vite build`. The release workflow and
  Docker image build also run this; if it fails locally it will fail before
  publishing the NAS image.
- `npm run dev:server` / `npm run dev:client` for local iteration.

## CLI / MCP

KindleFlow ships a CLI (`kindleflow`) and an MCP server (`kindleflow-mcp`)
that wrap the HTTP API. They are **not** deployed to the NAS — they're
intended to run on user machines (cron, scripts, Claude Desktop, etc.) against
the existing NAS server.

- Source: `cli/`, `mcp/`, `shared/`.
- Build: `npm run build:cli` and `npm run build:mcp` produce
  `dist/cli/cli/index.js` and `dist/mcp/mcp/server.js`.
- Auth: bearer tokens minted in the web UI (Settings → API tokens). Stored
  as SHA-256 hashes in the `api_tokens` SQLite table; plaintext is shown
  once on creation only.
- Browser carve-out: `/api/tokens*` endpoints accept the signed-in browser
  session user only, not bearer tokens. Every other endpoint accepts both
  session and bearer auth.
- Server orchestration endpoint `POST /api/articles/send-url` is the single
  call CLI/MCP make for `send` / `send_article`; it runs
  fetch → generate → (send | skip) honouring `sendMode: "auto" | "force" |
  "none"` so the client lib never has to re-implement the auto-send rules
  in `/api/articles/fetch` and `/api/articles/generate`.
- See `README.md` for full CLI/MCP usage and Claude Desktop config.

## Pre-merge checklist

Before pushing to `main` (which is also production):

1. `npm test` passes.
2. `npm run build` passes.
3. If touching anything that reads/writes `data/` schema or filenames, think
   about backwards compatibility — production data is live.
