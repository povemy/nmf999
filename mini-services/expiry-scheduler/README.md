# expiry-scheduler (port 3005)

The **actual recurring invocation** for the F3 expiry sweep, the late-payment
refund-reconcile ticks, the C2.8 webhook-delivery retry sweep and the G4.6
health-watch rail (missions: *Close Final Operational and Payment-Recovery
Gaps*, Phase 1 + Phase 2.3 C2.8 + G4.6 observability).
The sandbox has no cron daemon — this always-on service IS the
scheduler for this deployment; a platform scheduler / external cron is the
production equivalent (same contract: `POST /api/cron/<rail>` on an interval).

- `bun run dev` (bun --hot) — run from this directory.
- Interval: `SWEEP_INTERVAL_MS` (default 30 000 ms). Service objective: an
  expired reservation is released within interval + one bounded sweep pass
  (≤ 2 × interval, far inside the ≤ 5 min target in
  `performance/readiness-checklist.md`).
- Auth: sends `x-cron-secret` from `CRON_SECRET` (own env, else the project
  `.env`). The secret never appears in state, logs, or the status endpoint.
- Durable state: `state.json` (last tick / last success / failure streaks /
  alert ring). On boot, a stale last-success triggers an immediate catch-up
  tick + `MISSED_INTERVAL` alert.

## Rails (every `SWEEP_INTERVAL_MS`, default 30 s)

| kind       | endpoint (POST)                    | durable Setting marker      |
| ---------- | ---------------------------------- | --------------------------- |
| expiry     | /api/cron/expiry-sweep             | `cron.expiry_sweep.last`    |
| refund     | /api/cron/refund-reconcile         | `cron.refund_reconcile.last`|
| analytics  | /api/cron/analytics-tick           | `cron.analytics.last`       |
| affiliate  | /api/cron/affiliate-tick           | `cron.affiliate.last`       |
| sessions   | /api/cron/session-purge            | `cron.session_purge.last` (route self-throttles to 1 real purge / 10 min) |
| orders     | /api/cron/order-maintenance        | `cron.orders.last`          |
| webhook    | /api/cron/webhook-delivery         | `cron.webhook_delivery.last` |
| health     | /api/cron/health-watch (G4.6)      | `cron.health_watch.last`    |

- `webhook` kind (C2.8): retries pending seller webhook deliveries on the
  backoff schedule 1m → 5m → 15m → 1h → 4h → 12h → 24h (8 attempts total,
  then terminal `failed`). The sweep route is deadline-aware (~35 s) so the
  45 s tick timeout is never breached; leftover due rows roll to the next
  tick. Outcome is recorded in Setting `cron.webhook_delivery.last`.
- `health` kind (G4.6 observability): runs the shared liveness + readiness
  checks (`src/lib/obs/health.ts` — the same logic behind
  `/api/health/live` and `/api/health/ready`) and records
  `cron.health_watch.last` every tick, so `/api/health/scheduler`
  auto-lists the rail and the verdicts become durable heartbeat data.
  HTTP stays 200 with `ok:false` INSIDE the payload on a degraded check →
  `HEALTH_DEGRADED` alert here (throttled like every other alert).

## Alerts + webhook fan-out

Alerts (throttled per type — same alert re-fires at most every 10 min —
visible on `GET http://localhost:3005/`): `TICK_FAILED`, `TICK_UNREACHABLE`,
`OVERDUE_SWEEP`, `MISSED_INTERVAL`, `BACKLOG_HIGH`, `REFUND_STUCK`,
`WEBHOOK_BACKLOG_HIGH`, `HEALTH_DEGRADED`, `WEBHOOK_FAILED`,
`METRICS_PUSH_FAILED`.

When `ALERT_WEBHOOK_URL` is set, every alert recorded into the ring is ALSO
POSTed to that URL as a Discord-compatible `{"content": "<single-line
summary>"}` body (5 s `AbortController` timeout, same per-type 10-min throttle
as the ring — no double-firing inside the window). Webhook failures never
crash or slow the tick: they are caught and recorded as a throttled
`WEBHOOK_FAILED` ring entry (plus a structured warn log via
`src/lib/obs/log.ts`). Unset → zero network calls.

## Optional metrics push (fill-later, OFF by default)

If **both** `METRICS_PUSH_URL` and `METRICS_TOKEN` are set, every 2nd tick
(≈ 60 s at the default 30 s cadence) the scheduler GETs
`${APP_BASE}/api/metrics` with `X-Metrics-Token: ${METRICS_TOKEN}` and POSTs
the JSON snapshot to `METRICS_PUSH_URL` (with an optional `X-Push-Token:
${METRICS_PUSH_TOKEN}` header when that env is set). Both calls are bounded
by 5 s `AbortController` timeouts. Any failure → one throttled
`METRICS_PUSH_FAILED` alert + a structured warn log — never crashes, never
alert-spams. Either env unset → completely inert.

## Env knobs

`APP_BASE`, `SWEEP_INTERVAL_MS`, `OVERDUE_FACTOR`,
`BACKLOG_ALERT_THRESHOLD`, `REFUND_STUCK_ALERT_THRESHOLD`, plus the G4.6
optional fan-out: `ALERT_WEBHOOK_URL`, `METRICS_PUSH_URL`,
`METRICS_PUSH_TOKEN` (reuses `METRICS_TOKEN` for the `/api/metrics` fetch —
all resolved own-env-first, else the project `.env`, like `CRON_SECRET`).

## External monitoring (Phase 2.3 — P2.3-7 + G4.6 wiring)

This service's own status page (`GET :3005`) is **internal-only** — the gateway
does not route port 3005 — so an external uptime monitor cannot see it, and a
dead scheduler used to be a *silent* outage. External monitors should instead
poll the app's scheduler-health endpoint, which reads the durable
`cron.*.last` Setting rows this scheduler's ticks produce:

```bash
# dev (no CRON_SECRET configured — dev-open): plain poll
curl -s http://<app>/api/health/scheduler

# production / any CRON_SECRET deployment (timing-safe header, like cron routes)
curl -s -H "x-cron-secret: $CRON_SECRET" http://<app>/api/health/scheduler
```

Status: `healthy` → HTTP 200 (freshest expiry-sweep record younger than 90 s);
`stale` (the `cron.expiry_sweep.last` row is missing or older than 90 s —
scheduler likely down or the money rail failing) → HTTP 503, so status-code-
based monitors page on it. Per-rail ages are in `rails[].ageSeconds`; rails in
`staleRails` lag their cadence without failing the overall status.
See `src/app/api/health/scheduler/route.ts` and
`docs/phase23/process-supervision.md` for the full contract.

### Wiring to free collectors (G4.6)

- **UptimeRobot / any status-code monitor**: add an HTTP monitor for
  `GET /<app>/api/health/live` (process liveness, no auth) and — on
  CRON_SECRET deployments — `GET /api/health/scheduler` with the
  `x-cron-secret` header (UptimeRobot supports custom headers on its
  keyword/HTTP monitors; page on 503).
- **Alert notifications**: point `ALERT_WEBHOOK_URL` at a
  Discord/Slack-style incoming webhook (e.g. create a Discord channel webhook
  and paste the URL into the project `.env`) — every scheduler alert lands in
  that channel as a one-line summary, already throttled to at most one
  message per alert type per 10 minutes.
- **Metrics history**: point `METRICS_PUSH_URL` at any endpoint that accepts
  JSON POSTs (a tiny collector, a webhook relay, or a service like a
  healthchecks-style receiver) and set `METRICS_TOKEN` (already required by
  `/api/metrics`) — every 60 s the scheduler ships a full
  `/api/metrics` snapshot there. Keep both unset until you have a collector;
  unset = zero push traffic.
