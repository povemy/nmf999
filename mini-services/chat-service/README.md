# chat-service — the NOMOFEE chat hub (socket.io relay)

Single-file socket.io hub that fans chat events out to shoppers & sellers in
real time. **Persistence lives in the Next.js API routes** — this service only
relays events to rooms, and every connection/join is authorized by the app
(`POST {APP_BASE}/api/chat/hub-auth`, F-06). The Next API pushes saved
messages back through the internal `:RELAY_PORT /broadcast` endpoint
(`src/lib/chat.ts` → `CHAT_HUB_RELAY_URL`, default
`http://127.0.0.1:3103/broadcast`).

## Runtime shape

| Listener | Default | Env var | Bind | Purpose |
|---|---|---|---|---|
| Public socket.io | 3003 | `PORT` | all interfaces | browser websocket (sandbox form: `/?XTransformPort=3003` via the Caddy gateway) |
| Internal relay | 3103 | `RELAY_PORT` | **127.0.0.1 only** | Next API `POST /broadcast` (secret-gated) |

Other env: `CHAT_APP_BASE_URL` (default `http://127.0.0.1:3000` — the app it
authorizes against), `CHAT_RELAY_SECRET` (required in production; dev falls
back to a documented demo value), `CHAT_CORS_ALLOWED_ORIGINS` /
`CORS_ALLOWED_ORIGINS` (strict allowlist when set — set in production).
Ports are env-driven with the defaults above when unset/garbage
(G4 deploy-readiness, 2026-11-13): cPanel/Passenger assigns the public port
via its standard `PORT` env var.

## Run in dev (bun)

```bash
bun install
bun run dev          # bun --hot index.ts — ports 3003/3103
```

## Deploy on the cPanel webhost (Passenger, G4 single-host shape)

The production webhost runs Node.js apps through Passenger, which needs a
**plain-JS startup file** and assigns the app port via the standard `PORT`
env var. Both are handled by the compiled artifact:

1. **Startup file:** `mini-services/chat-service/chat-hub.cjs` — a
   self-contained CommonJS bundle (socket.io inlined, ~0.56 MB, `node
   chat-hub.cjs` boots both listeners). Committed to the repo so the GitHub
   import needs no build step on the host. When `index.ts` changes,
   regenerate it anywhere bun exists: `bun run build:deploy` (script:
   `bun build index.ts --target=node --format=cjs --outfile=chat-hub.cjs`).
2. **Node.js App (cPanel → "Setup Node.js App"):** application root =
   `mini-services/chat-service`, startup file = `chat-hub.cjs`. Passenger
   injects `PORT`; the internal relay keeps `RELAY_PORT` default 3103
   (loopback) — no config needed unless another service already owns 3103.
3. **App env vars (cPanel UI):** `NODE_ENV=production`,
   `CHAT_RELAY_SECRET=<openssl rand -hex 32 — same value the Next app's env
   uses>`, `CHAT_APP_BASE_URL=http://127.0.0.1:<next-app port>`,
   `CHAT_CORS_ALLOWED_ORIGINS=https://<your public storefront origin>`
   (comma-separate extra embedder origins). Without `CHAT_RELAY_SECRET` in
   production every broadcast is rejected (fail closed) — chat would
   silently appear dead until it is set.
4. **Route the public listener:** point `wss://chat.<domain>` (subdomain via
   the host's reverse proxy, WebSocket upgrade enabled) at the Passenger
   port assigned to this app, and set on the **Next app** env:
   `NEXT_PUBLIC_WS_URL=wss://chat.<domain>` (G0 seam — the browser then
   connects there; its origin is auto-appended to CSP connect-src at build
   time). Same-origin gateway routing (like the sandbox Caddy form) needs
   nothing extra.
5. **Firewall:** only the Passenger-assigned public port needs to be
   reachable through the proxy. `RELAY_PORT` binds loopback only, and the
   Next app (same host) calls `http://127.0.0.1:3103/broadcast` — leave it
   unexposed.

The SPLIT-BRAIN GUARD exits the whole process if either listener fails to
bind (no half-alive instance that silently drops messages) — Passenger/pm2
restarts it clean.

## Sandbox supervisor

In the sandbox, the expiry-scheduler supervises this hub when the project
`.env` sets `DEV_SUPERVISOR=1` (it respawns `bun run dev` here within 15 s if
`:3003` stops answering; output lands in `hub.log`). Production never sets
that flag — Passenger/pm2 owns supervision there.
