# Webhost Deploy Runbook (G4) — cPanel single-origin + Cloudflare R2 + Supabase

> **Scope:** the decided production shape (GROUNDWORK-ROADMAP.md §4/G4 topology note):
> **one cPanel webhost** runs the Next.js app (frontend + API) and the chat hub;
> **Supabase** is the Postgres database (nothing Supabase-specific — plain SQL over TLS);
> **Cloudflare free tier** fronts the domain (edge cache) and hosts media on **R2**.
> Baseline cost ≈ **$0/mo** (R2 free allowances at operator scale ≈ $11/mo worst case, §8).
>
> **What is already DONE in the repo** (nothing below needs refactoring):
> G0 origin/CORS seams, G1 PWA, G2 storage seam (`STORAGE_MODE` local/r2 driver),
> G3 dual-target build, chat-hub deploy-readiness (compiled `chat-hub.cjs` +
> `mini-services/chat-service/README.md` cPanel runbook), G4.6 observability
> (health-watch watchdog rail + alert webhook + metrics push — all fill-later),
> G4.7 PDPA export/delete. This runbook is pure **ops**: environment, processes,
> proxies, TLS, and the two dashboard-side checklists (R2, Supabase).
>
> **Companion docs:** `mini-services/chat-service/README.md` (chat hub detail),
> `docs/security/pdpa-dsr.md` (data-subject requests), `.env.example` (the master
> env list with fill-later comments), `docs/ops/postgresql-migration-plan.md`.

---

## 0. Target topology (one picture)

```
                    ┌──────────────── Cloudflare free (DNS + edge cache) ────────────────┐
                    │  yourdomain.com  (orange-cloud)          cdn.yourdomain.com → R2   │
                    └───────┬────────────────────────────────────────────┬───────────────┘
                            │ proxy HTTPS → webhost Apache               │ serves bucket
                            ▼                                            ▼
              ┌────────────────────── cPanel webhost (Apache + Passenger) ──────────────┐
              │  Next.js app   (Node app #1 — .next/standalone/server.js, PORT env)     │
              │  Chat hub     (Node app #2 — mini-services/chat-service/chat-hub.cjs)   │
              │  Scheduler    (pm2+bun OR cPanel cron curling /api/cron/* — see §5)      │
              │  TLS: AutoSSL   uploads/: .htaccess 308 → cdn (proxy.ts also armed)     │
              └───────────────────────────────┬────────────────────────────────────────┘
                                              │ Postgres over TLS (pooler, sslmode=require)
                                              ▼
                                     ┌── Supabase ──┐
                                     └───────────────┘
```

---

## 1. Order of operations (do NOT shuffle)

| # | Step | Doc section |
|---|---|---|
| 1 | Import repo to the host (GitHub) | §2 |
| 2 | Database: Supabase project + `db push` | §3 |
| 3 | Next.js app as cPanel Node app (build + startup + env) | §4 |
| 4 | Chat hub as second Node app | cross-ref (chat README) |
| 5 | Scheduler: pm2+bun or cPanel cron fallback | §5 |
| 6 | Apache: WS upgrade proxy + `/uploads/` redirect | §6 |
| 7 | TLS (AutoSSL) — needs the vhosts/subdomains from §6 first | §7 |
| 8 | Cloudflare: edge cache for `/_next/static` | §8 |
| 9 | R2 flip day (media off the webhost disk) | §9 |
| 10 | Supabase hardening (G4.5) | §10 |
| 11 | Observability wiring (G4.6) — UptimeRobot + webhooks | §11 |
| 12 | Go-live verification kit | §12 |

---

## 2. Repo → host

- cPanel → **Setup Node.js App** creates the app dir; or use Git Version Control
  (`/home/<user>/repositories/…`) and clone/import the project there.
- The repo needs **no build step for the chat hub** (`chat-hub.cjs` is committed).
  The Next.js app DOES need `next build` once (§4) — the host runs it via
  cPanel's "Run NPM Script", or you build locally and upload the standalone
  output (both paths documented in §4).
- **Never** set `DEV_SUPERVISOR=1` in any production env (sandbox-only supervisor;
  Passenger/pm2 own supervision in production).
- Check `git status` on the host right after import: `tailwind.config.ts` must
  NOT exist (twice resurrected by snapshots in the sandbox; the CI type gate now
  fails loudly if it returns — see GROUNDWORK-ROADMAP.md §9.6).

## 3. Database (Supabase — plain Postgres)

The Prisma datasource already targets `env("SUPABASE_DATABASE_URL")`; the app
uses zero Supabase-specific features (§ audited) — this is a plain Postgres URL:

```
postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require&connection_limit=10&connect_timeout=10
```

1. Supabase dashboard → new project (region close to the webhost — e.g. Singapore for MY hosting).
2. Copy the **Session pooler (IPv4)** connection string into the app env (§4) as
   `SUPABASE_DATABASE_URL`.
3. On the host (SSH or cPanel Terminal): `bunx prisma db push` (or
   `npx prisma db push`) — creates all tables/indexes. Seed if you want demo data:
   `bun prisma/seed.ts`.
4. **Free-tier gotcha:** idle Supabase projects PAUSE after ~1 week. The G4.6
   health-watch rail (§5, §11) does a `SELECT 1` every 30 s — that heartbeat
   alone keeps the project active. If you use the cron fallback (§5B), keep
   UptimeRobot or a cron'd `SELECT 1` anyway.
5. Hardening (IP allowlist, rotate keys) = §10, AFTER you know the webhost egress IP.

## 4. Next.js app on cPanel (Node app #1)

**Build (choose one):**
- **A. Build on the host:** cPanel Node.js App → Application root = repo root,
  Node version ≥ 20 → "Run NPM Install" → "Run NPM Script" = `build`
  (`package.json` `build` = `next build`; needs ~1.5–2 GB free RAM/disk — shared
  hosts with 1 GB RAM caps may struggle; if it OOMs use path B).
- **B. Build anywhere else** (local machine / GitHub Actions / the sandbox):
  run the same `build`, then upload **`.next/standalone/`** (self-contained —
  own node_modules subset + `server.js`) plus `.next/static/` → into
  `.next/standalone/.next/static/` and `public/` → into `.next/standalone/public/`.

**Startup:** `output: "standalone"` is already set in `next.config.ts`.
Passenger needs a plain-JS startup file that listens on `process.env.PORT` —
standalone's `server.js` does exactly that.

1. cPanel → **Setup Node.js App**:
   - Application root = repo root (path B: the folder you uploaded into).
   - Startup file = `.next/standalone/server.js`.
   - Node ≥ 20.
2. **Application environment variables** (cPanel UI "Environment variables") —
   the production set. Boot is **fail-closed** (instrumentation enforces these
   at process start — the process exits naming the missing var, see
   `src/instrumentation.ts`):
   - `NODE_ENV=production`
   - `SUPABASE_DATABASE_URL` (§3)
   - `PSP_WEBHOOK_SECRET`, `CRON_SECRET`, `MFA_ENCRYPTION_KEY`,
     `IMPORT_TOKEN_ENC_KEY`, `ORDER_ACCESS_SECRET`, `EMAIL_OTP_SECRET` — six
     secrets, generate each with `openssl rand -hex 32`.
     (`CRON_SECRET` must match the scheduler's / cron jobs' secret.)
   - `EMAIL_PROVIDER` block (see `.env.example` — Resend etc.).
   - `CHAT_RELAY_SECRET` (same value as the chat hub app gets — without it every
     broadcast is rejected; chat silently appears dead),
   - `CHAT_HUB_RELAY_URL=http://127.0.0.1:3103/broadcast` (default — only
     change if the hub's RELAY_PORT differs),
   - `NEXT_PUBLIC_WS_URL=wss://chat.<domain>` (G0 seam — browser connects there;
     CSP auto-appends the origin at build time — set it BEFORE `next build`),
   - `SHIPPING_WEBHOOK_SECRET`, `METRICS_TOKEN`, `IMPORT_CAP_SECRET`,
     `RESEND_WEBHOOK_SECRET` (warn-only at boot, but set them).
   - Media: leave `STORAGE_MODE` unset/local on day 1; R2 flip is §9.
   - Observability (fill-later, G4.6): `ALERT_WEBHOOK_URL`, `METRICS_PUSH_URL`,
     `METRICS_PUSH_TOKEN` (§11).
3. Restart the app from cPanel; hit `https://<domain>/api/health/ready` → expect
   `{"data":{…}}` with 200.

## 5. Scheduler (expiry/refund/analytics/… rails + the G4.6 watchdog)

Two supported shapes — pick ONE:

- **A. Long-running process (pm2 + bun) — full feature set.** All 8 rails tick
  every 30 s AND the alert webhook + metrics push (G4.6) fan out from this
  process. Via SSH: install bun in user space (`curl -fsSL https://bun.sh/install | bash`),
  then `pm2 start bun --name scheduler --cwd ~/path/mini-services/expiry-scheduler -- run dev`
  and `pm2 save`. Scheduler env: `CRON_SECRET` (same as app), `APP_BASE`
  (default `http://127.0.0.1:3000` — set to the app's Passenger port if not 3000),
  optionally `ALERT_WEBHOOK_URL` / `METRICS_PUSH_URL` / `METRICS_PUSH_TOKEN`.
  `DEV_SUPERVISOR` unset.
- **B. cPanel cron fallback — no extra process.** Cron every minute (cPanel →
  Cron Jobs), one line per rail, curl with the shared secret:
  ```
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/expiry-sweep >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/refund-reconcile >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/analytics-tick >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/affiliate-tick >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/session-purge >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/order-maintenance >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/webhook-delivery >/dev/null
  * * * * * curl -s -X POST -H "x-cron-secret: <secret>" http://127.0.0.1:<app-port>/api/cron/health-watch >/dev/null
  ```
  Rails are idempotent DB sweeps tolerant of 60 s cadence (staleness verdicts in
  `/api/health/scheduler` are computed from the recorded cadence). Webhook/metrics
  fan-out does NOT run in this mode → use UptimeRobot + external alerting (§11).
  Verify the marker list: `GET /api/health/scheduler` (with the secret) — all 8
  rails must show `fresh`, including `cron.health_watch.last`.

## 6. Apache: reverse proxy (WS upgrade) + `/uploads/` redirect

The webhost's Apache fronts Passenger. Two additions in the **app root's
`.htaccess`** (or the vhost if your host allows per-domain vhost includes):

**a. WebSocket upgrade for the chat hub** (subdomain `chat.<domain>` → hub port):
```apache
# chat.<domain> vhost/.htaccess — proxy WSS to the chat hub Passenger port
RewriteEngine On
RewriteCond %{HTTP:Upgrade} =websocket [NC]
RewriteRule ^(.*)$ ws://127.0.0.1:<hub-port>/ [P,L]
ProxyPreserveHost On
ProxyPass / http://127.0.0.1:<hub-port>/
ProxyPassReverse / http://127.0.0.1:<hub-port>/
```
(On cPanel this usually lives in the subdomain's document-root `.htaccess`; some
hosts require it via their "Proxy" UI or `vhost` include — ask support, it is a
standard request. `mod_proxy_wstunnel`/`mod_proxy` must be enabled — they are on
every cPanel stack that advertises Node.js apps.)

**b. Legacy `/uploads/` → R2 CDN redirect** (authoritative on Apache because
Passenger setups serve `public/` straight from Apache, bypassing Node — the
in-app `src/proxy.ts` layer is armed with the same envs and is the fallback for
hosts where Node serves statics; both layers together are idempotent):
```apache
RedirectMatch 308 ^/uploads/(.*)$ https://cdn.yourdomain.com/uploads/$1
```
Add this only on R2 flip day (§9) — before that, `/uploads/` must serve local
files from `public/uploads/`.

## 7. TLS (AutoSSL)

1. cPanel → SSL/TLS Status → AutoSSL (Let's Encrypt / cPanel provider) for the
   domain + `chat.` + `cdn.` subdomains — do this AFTER §6 creates them.
2. Verify `https://` on all three + `wss://chat.<domain>` handshake (§12).
3. HSTS is already sent by the app (`next.config.ts` headers) — do not add
   Apache-level HSTS on top (double headers).

## 8. Cloudflare free tier (edge cache)

1. Add the site to Cloudflare (free plan), keep DNS records pointing at the
   webhost, orange-cloud the A/AAAA records.
2. Cache rule (default behavior is fine): `/_next/static/*` is immutable-hashed
   → cached at edge; `/api/*` must never be cached — confirm a Cache Rule:
   `Bypass cache` for URI Path starts with `/api/`.
3. WebSockets are supported on free plans — no config needed for `chat.`.
4. **Do not** enable "Rocket Loader"/"Auto Minify" style HTML rewriters on an
   SPA with strict CSP (the app sets its own CSP; loaders inject scripts that
   violate it).

## 9. R2 flip day (media → Cloudflare R2)

Pre-staged in the repo: the driver (`src/lib/storage/r2.ts`) + the fill-later
credential block in `.env`/`.env.example` + the proxy redirect (§6b + `src/proxy.ts`).

1. Cloudflare dashboard → **R2** → Create bucket `nomofee-uploads` (card on file
   required for the free tier; egress is always $0 — pricing table in
   GROUNDWORK-ROADMAP.md §8).
2. Bucket → Settings → **Connect custom domain** `cdn.yourdomain.com` (same CF
   account/zone). Do NOT use the public `r2.dev` URL in production (rate-limited,
   not for production traffic).
3. Bucket → Manage API Tokens → **Object Read & Write**, scope = this bucket →
   note the **Access Key ID** + **Secret Access Key** (secret shown ONCE).
4. App env (cPanel UI) — the pre-staged block:
   ```
   STORAGE_MODE=r2
   R2_ACCOUNT_ID=<dashboard R2 → account id sidebar>
   R2_ACCESS_KEY_ID=<token key id>
   R2_SECRET_ACCESS_KEY=<token secret>
   R2_BUCKET=nomofee-uploads
   R2_PUBLIC_BASE_URL=https://cdn.yourdomain.com
   ```
   Boot is fail-loud: in `r2` mode with any of the 5 missing, the process exits
   naming the exact env var.
5. Copy existing local media into the bucket under the `uploads/` key prefix
   with correct content-types (from the host or anywhere with the creds):
   `aws s3 cp public/uploads/ s3://nomofee-uploads/uploads/ --recursive --endpoint-url https://<account>.r2.cloudflarestorage.com`
   (or rclone). Sandbox volume is near-empty — production data depends on how
   long local mode ran.
6. Enable the Apache redirect (§6b) + restart the app (env change). The proxy.ts
   layer picks the same envs up automatically (runtime read, no rebuild).
7. Verify: upload something through the app (e.g. a campaign banner) → object
   appears in the bucket; its URL `https://cdn.yourdomain.com/uploads/...` loads;
   a legacy `/uploads/...` URL returns **308 → cdn**.

## 10. Supabase hardening (G4.5 — dashboard only)

- [ ] **Network allowlist:** Supabase → Database → Network restrictions → allow
      ONLY the webhost's egress IPv4 (ask hosting support for the server's
      shared egress IP; if the host pools egress IPs, add all of them as /32s).
      Applies to the pooler endpoint the app uses. Do this ONLY after the app
      is live and you have confirmed the egress IP — an wrong IP = instant
      `NOT_READY`.
- [ ] SSL-only: already enforced (URL is `sslmode=require`; Supabase refuses
      plaintext anyway). Nothing to toggle.
- [ ] **Rotate keys if ever exposed:** `SUPABASE_SERVICE_ROLE_KEY` /
      anon key are re-issued from Settings → API. (The app works without the
      service-role key unless import features are used — check your env.)
- [ ] Backups: free tier = daily backups kept 7 days. If order volume becomes
      real, either export a weekly dump to R2 (`pg_dump | aws s3 cp - …` with
      the R2 creds) or upgrade for PITR. Zero-cost start: the 7-day window +
      R2 dumps.
- [ ] Pause protection: the 30 s health-watch heartbeat (§5) keeps the project
      from being flagged idle — verify after a week of uptime.

## 11. Observability wiring (G4.6 — fill-later, all optional)

Built and dormant; three envs turn each layer on (scheduler env if §5A, else
external services):

- [ ] **Uptime alerting (recommended baseline, 2 min):** UptimeRobot (free) →
      HTTP monitor on `https://<domain>/api/health/live` (30–60 s interval) +
      a keyword/JSON monitor on `/api/health/ready` (expects 200). Alert email
      on 2 consecutive failures.
- [ ] **`ALERT_WEBHOOK_URL`** (scheduler mode §5A only): Discord/Slack-style
      webhook URL — scheduler POSTs one-line alert summaries (TICK_FAILED,
      HEALTH_DEGRADED, BACKLOG_HIGH, WEBHOOK_BACKLOG_HIGH, METRICS_PUSH_FAILED
      …) with the same 10-min per-type throttle as its alert ring.
- [ ] **`METRICS_PUSH_URL` + `METRICS_TOKEN`** (+ optional
      `METRICS_PUSH_TOKEN`): every ~60 s the scheduler GETs `/api/metrics`
      (token-gated, never public) and POSTs the snapshot to your collector —
      any endpoint that accepts JSON works (a tiny Cloudflare Worker writing to
      R2/D1, Grafana Cloud free, Better Stack, or a Discord webhook for a
      poor-man's trend feed).
- [ ] Ops habit: `/api/health/scheduler` (with cron secret) is the one-glance
      "are all rails fresh" view — 8 rails incl. `cron.health_watch.last`.

## 12. Go-live verification kit

Run after every deploy/flip (mirrors GROUNDWORK-ROADMAP.md §7):

```
bun run typecheck && bun run lint        # in the repo, before building
GET  /api/health/live      → 200 {data:{status:"live"}}
GET  /api/health/ready     → 200 (DB reachable)
GET  /api/health/scheduler → 200, 8 rails fresh (with x-cron-secret)
GET  /api/health           → 200 (full heartbeat incl. ledger invariants)
```

Browser golden paths: login → PDP → add to cart → checkout quote → chat
send/receive (wss!) → admin dashboard. Settings → "Your data (PDPA)" →
Download my data produces the JSON file. Mobile width sanity check.

Rollback: each piece is env-flippable — `STORAGE_MODE=local` (media back to
disk), `NEXT_PUBLIC_WS_URL` (chat origin), scheduler/cron lines removable. No
schema changes are needed to roll any layer back.

---

*G4 webhost ops core — written 2026-11-13 alongside: proxy `/uploads/` redirect
(verified 308 + query preservation on an isolated instance), scheduler health
watchdog (G4.6, verified live), PDPA export/delete (G4.7, verified end-to-end).
Keep this file in sync with reality or it is worthless.*
