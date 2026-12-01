# PREVIEW_MODE_DOCUMENTATION.md

How the two serving modes work after the master preview-stability task. Secrets are never printed here — env var NAMES only.

---

## 1. Architecture

```
IDE Preview Panel (opaque-origin sandboxed iframe, Origin: null)
   → platform edge (TLS) → platform gateway :81 (root-owned, UNCHANGED)
       default route → 127.0.0.1:3000  ──► PRODUCTION PREVIEW SERVER  (next build / standalone)
       ?XTransformPort=3003           ──► chat hub (mini-service, unchanged)

Direct development (localhost only):
   http://127.0.0.1:3002              ──► DEV SERVER (next dev, Turbopack, HMR)

Aux (unchanged): chat hub :3003 · scheduler :3005 (loopback) · chat relay :3103 (loopback)
```

**Port deviation from the task's suggested layout (3001 for preview), and why:** the platform gateway's default route is hardwired to `127.0.0.1:3000` by a root-owned config this sandbox user cannot read or modify (verified: permission denied; the gateway binary is additionally guarded). The gateway is the ONLY path the IDE preview can reach, so the production preview server takes :3000, and dev moves to loopback :3002. The repo's own Caddyfile F-06 comment already designated ":3002 dev" as the intended internal dev port, so this is the layout the repo's ops model anticipated. No additional port is exposed externally — :3000 now binds loopback-only, same as the public surface it serves.

## 2. Port assignments

| Port | Process | Binding | Purpose |
|---|---|---|---|
| 3000 | `node .next-preview/standalone/server.js` | 127.0.0.1 | Production preview — what the IDE preview panel sees (via gateway) |
| 3002 | `next dev` | 127.0.0.1 | Development — Turbopack + HMR, direct localhost only |
| 3003 | chat hub (bun, mini-service) | *:3003 | Unchanged (gateway routes `?XTransformPort=3003`) |
| 3005 | expiry-scheduler (bun) | 127.0.0.1 | Unchanged — cron ticks now POST to :3000 (the preview server) |
| 81 | platform gateway (root) | *:81 | UNCHANGED — never modified by this task |

## 3. Build directory separation

| Mode | distDir | Created by | Notes |
|---|---|---|---|
| Dev | `.next` (default) | `next dev` | untouched warm cache, dev-only artifacts |
| Preview | `.next-preview` | `bun run build:preview` (via `NEXT_DIST_DIR=.next-preview`) | includes `standalone/` + copied `static` + `public` |

The two processes can never collide: dev never reads `.next-preview`, the preview server never writes `.next`. `next.config.ts`'s existing `NEXT_DIST_DIR` gate (staging-tested mechanism) selects the preview directory — no other config change needed. The dev-only `NODE_OPTIONS --require dev-preview-guard.cjs` preload is inherited ONLY by the dev script; the preview start script explicitly deletes `NODE_OPTIONS` for its child.

## 4. Required environment variables (names only — values live in `.env`)

Standard app env (already present): `SUPABASE_DATABASE_URL`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `PSP_WEBHOOK_SECRET`, `CRON_SECRET`, plus optional blocks (all documented in `.env.example`).

**Provisioned for the preview process by `scripts/ensure-preview-secrets.ts`** (idempotent; appends only when missing; marked block in `.env`): `MFA_ENCRYPTION_KEY`, `IMPORT_TOKEN_ENC_KEY`, `ORDER_ACCESS_SECRET`, `EMAIL_OTP_SECRET`, `EMAIL_PROVIDER=resend`, `RESEND_API_KEY` (sandbox dummy), `EMAIL_FROM` (sandbox dummy). These satisfy the production boot guard (`instrumentation-node.ts → enforceProductionSecrets`) which is FATAL without them. **A real deployment MUST replace that entire marked block with real values.**

**Preview-process-only runtime flags** (set by `scripts/start-preview.ts`, never persisted): `PREVIEW_OPAQUE_COMPAT=1` — the narrowly-scoped opaque-origin CORS accommodation for the sandboxed preview iframe (see `src/proxy.ts` PHASE-5 comment for the security review: CORS response layer only, exact `Origin: null` reflection, CSRF mutation rules untouched).

## 5. Commands

```bash
# --- normal development (unchanged experience, now on :3002) ---
bun run dev                      # ensure-env → ensure-preview-stack → next dev -H 127.0.0.1 -p 3002
                                 # (SM_DEV_PORT=3000 env restores the old port if ever needed)

# --- production preview lifecycle ---
bun run build:preview            # one-time/repeat build → .next-preview (static + public copied in)
bun run preview:start            # idempotent stack ensure: secrets → server on :3000 → supervisor
bun run preview:status           # supervisor/server/probe status line
bun run preview:stop             # stops supervisor + preview server (dev + mini-services untouched)

# --- verification helpers ---
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/     # preview
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3002/     # dev
bun run lint && bun run typecheck
```

## 6. Process management

- `scripts/preview-supervisor.sh` — single-flight (pidfile, pid-reuse-safe), probes `GET /:3000/api/sf/app-config` every 10 s, respawns after 2 consecutive failures (20 s — a slow moment never triggers it), kills a wedged-but-listening server before respawning (identity verified twice, incl. `PORT=3000` in the target's environment — the dev tier is also titled "next-server" but can never be collateral), rapid-fail circuit: 3 quick deaths → loud FATAL log + pacing to 1 respawn/10 min (no infinite silent loop). `stop`/`status` subcommands. **2026-11-19 incident addendum (`marketplace-warmingup.md`):** a platform reboot can strip `.next-preview/standalone/node_modules` (Turbopack's traced server externals — the old "NEVER rebuilds" rule then booted a server that 500s every DB route at module load; the user-visible symptom was the homepage's "Marketplace is warming up" screen). The chain now self-heals: new `scripts/lib/preview-build.ts` provides `standaloneIntact()` + a single-flight auto-rebuild (atomic mkdir lock at `/tmp/sm-preview-build.lock`, stale after 15 min); `ensure-preview-stack` rebuilds before starting when :3000 is dark; `start-preview` rebuilds on respawn and refuses to spawn a server that would 500 every DB route. Live drills: boot-path recovery ≈23 s, supervisor-path recovery ≈3m16 s, zero human intervention. ALSO from the same incident: the DB URL's Prisma `connection_limit` is now 6 per process (dev+preview = 12 ≤ the server-side 15-session cap; it was 10×2=20 — a persistent EMAXCONNSESSION landmine), plus `pool_timeout=30`.
- `scripts/start-preview.ts` — port-checked (no double-start), loads `.env` into the child, writes `/tmp/sm-preview.pid`, waits up to 10 s for the port, reports startup deaths with FATAL.
- `scripts/ensure-preview-stack.ts` — called by the `dev` script at every boot: provisions secrets → starts server if :3000 dark → revives the supervisor. Makes the whole stack self-healing across sandbox reboots (platform boot runs `bun run dev`, which brings up BOTH tiers).
- The pre-existing expiry-scheduler DEV_SUPERVISOR (opt-in, ON in this sandbox) probes :3000 every 15 s and respawns `bun run dev` on double-failure — under the new layout its "dev server" probe now watches the PREVIEW server, and its respawn spawns the full stack (convergent backstop, no modification needed). The legacy `dev-supervisor.sh`/`warm-server.sh` probe targets were updated (dev→:3002; warm-server stays on :3000 by design — it warms what the user sees).

## 7. How to return to normal development only

Development never left — it is always available at `http://127.0.0.1:3002` with HMR. To stop serving the preview entirely: `bun run preview:stop` (the gateway will then show its error page for the preview panel until `bun run preview:start` is run again). To fully restore the pre-task single-server layout, see `PREVIEW_STABILITY_ROLLBACK.md`.

## 8. Known limitations

- Preview reflects the last `bun run build:preview`; run it after code changes to update what the IDE preview shows.
- Email-dependent flows are unavailable in the preview (sandbox-dummy provider — fails at delivery; equally unavailable in dev, which fails closed with 503). No real email leaves the sandbox.
- `warm-server.sh`/`dev-watchdog.sh` behaviour intentionally warms :3000 (the preview surface).
- The hourly platform keepalive cron probes :3000 — now the preview server (still an HTTP 200 health signal for what the user sees).
- The opaque-origin accommodation (`Origin: null` reflection) is intentionally limited to the preview process; normal production deployments never set that flag.
