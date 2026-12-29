// ============================================================================
// EXPIRY-SCHEDULER — the ACTUAL recurring invocation for the F3 expiry sweep,
// the late-payment refund-reconcile ticks and the C2.8 webhook-delivery
// retry sweep (mission: final operational gaps, Phase 1 req 1 + Phase 2.3
// C2.8: "documenting a cron command is not sufficient").
// ----------------------------------------------------------------------------
// This deployment (the sandbox) has no cron daemon, so the recurring
// invocation is THIS always-on scheduler service: every INTERVAL_MS it POSTs
//   • http://APP_BASE/api/cron/expiry-sweep      (release expired reservations)
//   • http://APP_BASE/api/cron/refund-reconcile  (process late-payment refund cases)
//   • http://APP_BASE/api/cron/webhook-delivery  (retry pending seller webhook deliveries — C2.8)
// In a platform deployment the same contract is satisfied by the platform
// scheduler / external cron — this service is the running proof for THIS
// environment and the reference implementation for that swap.
//
// DURABILITY + ALERTS:
//   • state.json persists last-tick/last-success/failure streaks across
//     restarts (bun --hot reloads and hard restarts alike).
//   • On boot, a last-success older than the interval triggers an immediate
//     catch-up tick + a MISSED_INTERVAL alert (mission req 7).
//   • Alerts (bounded ring, throttled per type) for: failed ticks (≥2
//     consecutive), unreachable app, overdue sweeps (no success for 3×
//     interval), expiry backlog above threshold, refund cases stuck in
//     failed/unknown states. Everything is visible on GET / (port 3005).
//
// SECURITY: if CRON_SECRET is configured (env or the project .env), it is
// sent as the `x-cron-secret` header on every tick. The secret is NEVER
// written to state.json, logs, or the status endpoint — only the boolean
// `secretConfigured` is exposed. When the app runs fail-closed (production
// without a secret), ticks get 503 CRON_NOT_CONFIGURED → TICK_FAILED alerts,
// which is exactly the intended loud failure.
//
// SANDBOX PROCESS SUPERVISOR (work order 14 + G4 hygiene 2026-11-13, opt-in):
// this sandbox reaps every process spawned from an agent tool session when
// that session ends — including `next dev` and the chat hub. The platform
// only starts them once at boot, so after an agent-driven restart nothing
// would bring them back and the preview stays dark (chat sockets die).
// This service is ALREADY an always-on supervisor, so when the project
// .env sets DEV_SUPERVISOR=1 it keeps BOTH sandbox tiers alive: every 15 s
// it checks port 3000 (the dev server) and port 3003 (the chat hub) and
// respawns each via a detached child of THIS persistent process when down
// (hub output → mini-services/chat-service/hub.log). Default OFF —
// deployments without the flag are completely unaffected; on the production
// webhost the flag stays unset (Passenger/pm2 own supervision there).
//
// G4.6 OBSERVABILITY (health-watch rail + alert fan-out, 2026-11-13):
//   • NEW rail "health" → POST /api/cron/health-watch on the SAME cadence —
//     process-liveness + DB-readiness verdict (lib/obs/health.ts), durable
//     Setting row cron.health_watch.last (auto-listed by /api/health/scheduler).
//     HTTP stays 200 with ok:false INSIDE the payload on a degraded check →
//     HEALTH_DEGRADED alert here (same throttle as every other alert).
//   • Alerts fan out to an OPTIONAL webhook (ALERT_WEBHOOK_URL, Discord-
//     compatible {"content": …} body, 5 s AbortController timeout, the SAME
//     per-type 10-min throttle as the ring; failures → throttled
//     WEBHOOK_FAILED ring entry and NEVER crash/slow the tick). Unset → zero
//     network calls.
//   • OPTIONAL metrics push (METRICS_PUSH_URL + METRICS_TOKEN both required,
//     every 2nd tick ≈ 60 s at the default 30 s cadence): GET
//     ${APP_BASE}/api/metrics → POST the snapshot to the collector
//     (optional X-Push-Token via METRICS_PUSH_TOKEN). Failures → throttled
//     METRICS_PUSH_FAILED alert + structured warn log. Unset → inert.
//   • New code paths log through src/lib/obs/log.ts (logStructured — one
//     JSON line, import-safe for bun mini-services: console + JSON only).
// ============================================================================

import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
// G4.6: shared structured logger — zero-dep (console + JSON only), so it is
// import-safe from this bun mini-service. Relative path into the app tree;
// typechecked by THIS service's tsconfig via the followed import.
import { logStructured } from "../../src/lib/obs/log";

const PORT = 3005;
const APP_BASE = process.env.APP_BASE ?? "http://127.0.0.1:3000";
const OVERDUE_FACTOR = Number(process.env.OVERDUE_FACTOR ?? 3);
const BACKLOG_ALERT_THRESHOLD = Number(process.env.BACKLOG_ALERT_THRESHOLD ?? 100);
const REFUND_STUCK_ALERT_THRESHOLD = Number(process.env.REFUND_STUCK_ALERT_THRESHOLD ?? 1);
const TICK_TIMEOUT_MS = 45_000; // > app-side sweep durations (sweeps are batch-bounded)
const ALERT_THROTTLE_MS = 10 * 60_000; // same alert type re-fires at most every 10 min
const ALERT_RING = 50;
const STATE_FILE = `${import.meta.dir}/state.json`;
const PROJECT_ENV = new URL("../../.env", import.meta.url).pathname;

type Kind = "expiry" | "refund" | "analytics" | "affiliate" | "sessions" | "orders" | "webhook" | "health" | "reviews" | "fulfilment" | "finint" | "settlement" | "videoreconcile" | "autocancel";
type EndpointState = {
  lastTickAt: string | null;
  lastSuccessAt: string | null;
  lastOutcome: Record<string, unknown> | null;
  consecutiveFailures: number;
  lastError: string | null;
  ticks: number;
};
type Alert = { at: string; type: string; detail: string };

// --- CRON_SECRET resolution: own env first, then the project .env (this
// service is part of the deployment, started from its own directory). ---
function readProjectEnv(): Record<string, string> {
  try {
    const txt = readFileSync(PROJECT_ENV, "utf8");
    const out: Record<string, string> = {};
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      // noUncheckedIndexedAccess-safe: group 2 (.*) always participates when
      // the overall match succeeds, so the ?? "" fallback is unreachable —
      // the guard exists only to satisfy the strict checker.
      if (m && m[1] !== undefined) {
        out[m[1]] = (m[2] ?? "").replace(/^["']|["']$/g, "");
      }
    }
    return out;
  } catch {
    return {};
  }
}
const projectEnv = readProjectEnv();
// G6.4c: resolution order matches CRON_SECRET below — own env first, then the
// project .env (Bun only auto-loads .env from THIS service's cwd, so the
// sandbox override SWEEP_INTERVAL_MS=120000 in the project root needs the
// explicit fallback to ever be seen here).
const INTERVAL_MS = Number(process.env.SWEEP_INTERVAL_MS || projectEnv["SWEEP_INTERVAL_MS"] || 30_000);
const CRON_SECRET = process.env.CRON_SECRET || projectEnv["CRON_SECRET"] || "";
const DEV_SUPERVISOR = process.env.DEV_SUPERVISOR || projectEnv["DEV_SUPERVISOR"] || "";
// G4.6: optional observability fan-out — SAME resolution precedence as
// CRON_SECRET (own env, else the project .env). All four default to "" →
// the webhook/metrics-push code paths are completely inert (zero network
// calls, zero log lines) until an operator sets them.
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || projectEnv["ALERT_WEBHOOK_URL"] || "";
const METRICS_PUSH_URL = process.env.METRICS_PUSH_URL || projectEnv["METRICS_PUSH_URL"] || "";
const METRICS_PUSH_TOKEN = process.env.METRICS_PUSH_TOKEN || projectEnv["METRICS_PUSH_TOKEN"] || "";
const METRICS_TOKEN = process.env.METRICS_TOKEN || projectEnv["METRICS_TOKEN"] || "";

type State = {
  service: string;
  startedAt: string;
  intervalMs: number;
  endpoints: Record<Kind, EndpointState>;
  alerts: Alert[];
};
const freshEndpoint = (): EndpointState => ({
  lastTickAt: null,
  lastSuccessAt: null,
  lastOutcome: null,
  consecutiveFailures: 0,
  lastError: null,
  ticks: 0,
});
function freshState(): State {
  return {
    service: "expiry-scheduler",
    startedAt: new Date().toISOString(),
    intervalMs: INTERVAL_MS,
    endpoints: { expiry: freshEndpoint(), refund: freshEndpoint(), analytics: freshEndpoint(), affiliate: freshEndpoint(), sessions: freshEndpoint(), orders: freshEndpoint(), webhook: freshEndpoint(), health: freshEndpoint(), reviews: freshEndpoint(), fulfilment: freshEndpoint(), finint: freshEndpoint(), settlement: freshEndpoint(), videoreconcile: freshEndpoint(), autocancel: freshEndpoint() },
    alerts: [],
  };
}

let state: State = freshState();
try {
  const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as State;
  if (raw && raw.endpoints && raw.endpoints.expiry && raw.endpoints.refund) {
    // carry over durable fields; startedAt/interval reflect THIS process.
    // analytics endpoint joined later — backfill a fresh state if absent.
    state = {
      ...raw,
      service: "expiry-scheduler",
      startedAt: new Date().toISOString(),
      intervalMs: INTERVAL_MS,
      alerts: raw.alerts ?? [],
      endpoints: { ...raw.endpoints, analytics: raw.endpoints.analytics ?? freshEndpoint(), affiliate: raw.endpoints.affiliate ?? freshEndpoint(), sessions: raw.endpoints.sessions ?? freshEndpoint(), orders: raw.endpoints.orders ?? freshEndpoint(), webhook: raw.endpoints.webhook ?? freshEndpoint(), health: raw.endpoints.health ?? freshEndpoint(), reviews: raw.endpoints.reviews ?? freshEndpoint(), fulfilment: raw.endpoints.fulfilment ?? freshEndpoint(), finint: raw.endpoints.finint ?? freshEndpoint(), settlement: raw.endpoints.settlement ?? freshEndpoint(), videoreconcile: (raw.endpoints as Record<string, EndpointState>).videoreconcile ?? freshEndpoint(), autocancel: (raw.endpoints as Record<string, EndpointState>).autocancel ?? freshEndpoint() },
    };
  }
} catch {
  /* first boot (or unreadable state) — start fresh */
}
function saveState() {
  try {
    // ATOMIC (3-stage audit fix W1-1): write-temp-then-rename so concurrent
    // readers never observe a truncated JSON (interleaved writeFileSync from
    // two instances was a real corruption window; rename is atomic on POSIX).
    const tmp = `${STATE_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, STATE_FILE);
  } catch (e) {
    console.error(`[expiry-scheduler] state persist failed: ${e instanceof Error ? e.message : e}`);
  }
}

const lastAlertAt = new Map<string, number>();
function alert(type: string, detail: string, opts?: { webhook?: boolean }) {
  const now = Date.now();
  const last = lastAlertAt.get(type) ?? 0;
  if (now - last < ALERT_THROTTLE_MS) return; // throttle identical alert types
  lastAlertAt.set(type, now);
  const at = new Date().toISOString();
  state.alerts.push({ at, type, detail });
  if (state.alerts.length > ALERT_RING) state.alerts = state.alerts.slice(-ALERT_RING);
  console.log(`[ALERT] ${type}: ${detail}`);
  // G4.6: optional alert-webhook fan-out — dispatched ONLY when the ring
  // entry was actually recorded, so the webhook inherits the exact SAME
  // per-type 10-min throttle (no double-firing inside the window).
  // Fire-and-forget: a webhook failure can never crash or slow the tick.
  if (opts?.webhook !== false) void dispatchAlertWebhook(type, detail, at);
}

// G4.6: POST a single-line alert summary to ALERT_WEBHOOK_URL (Discord-
// compatible {"content": …}). Unset → returns immediately, ZERO network
// calls. Failures → one structured warn log + a throttled WEBHOOK_FAILED
// ring entry (ring-only: `webhook: false` prevents recursive dispatch).
async function dispatchAlertWebhook(type: string, detail: string, at: string): Promise<void> {
  if (!ALERT_WEBHOOK_URL) return;
  const content = `[expiry-scheduler] ${type}: ${detail} (${at})`.replace(/\s+/g, " ").trim().slice(0, 500);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 5_000);
  try {
    const res = await fetch(ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content }),
      signal: ctl.signal,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logStructured("warn", "alert_webhook_failed", { type, error: msg.slice(0, 200) });
    alert("WEBHOOK_FAILED", `alert webhook POST failed: ${msg}`, { webhook: false });
  } finally {
    clearTimeout(timer);
  }
}

const ROUTES: Record<Kind, string> = {
  expiry: `${APP_BASE}/api/cron/expiry-sweep`,
  refund: `${APP_BASE}/api/cron/refund-reconcile`,
  analytics: `${APP_BASE}/api/cron/analytics-tick`,
  affiliate: `${APP_BASE}/api/cron/affiliate-tick`,
  // Phase 1 (C3): expired-session purge — the route self-throttles to one
  // real purge per 10 minutes; every tick here just keeps it durable.
  sessions: `${APP_BASE}/api/cron/session-purge`,
  // Phase 2 (A5): order maintenance (auto-complete sweep + mock tracking
  // tick) — moved OFF the shopper request path (/api/me/orders) onto this rail.
  orders: `${APP_BASE}/api/cron/order-maintenance`,
  // Phase 2.3 (C2.8): real seller webhook delivery — retry rail for pending
  // WebhookDelivery rows (the first attempt fires inline on the order paths;
  // this sweep owns the backoff schedule 1m→5m→15m→1h→4h→12h→24h, 8 attempts).
  webhook: `${APP_BASE}/api/cron/webhook-delivery`,
  // G4.6 (observability): health-watch rail — runs the shared liveness +
  // readiness checks (lib/obs/health.ts) and records Setting
  // cron.health_watch.last every tick, so /api/health/scheduler auto-lists
  // it and the verdicts become durable scheduler heartbeat data.
  health: `${APP_BASE}/api/cron/health-watch`,
  // Review moderation rail — auto-approves pending reviews older than the
  // 2-day SLA (operator policy 2026-12-10); writes Setting
  // cron.review_moderation.last, so /api/health/scheduler auto-lists it.
  reviews: `${APP_BASE}/api/cron/review-moderation`,
  // Fulfilment-watch rail (2026-12-12 policy build): seller-consequence
  // recording (order_not_acknowledged / late_collection /
  // missed_fulfilment_protection), courier-outage auto-waive and the
  // alert-only non-delivery watchdog. The route self-throttles to ~5 min;
  // every tick here keeps it durable. NEVER transitions orders, never
  // touches requests/refunds, never moves money (frozen invariants).
  fulfilment: `${APP_BASE}/api/cron/fulfilment-watch`,
  // Financial-integrity watchdog rail (finint spec §6 scheduled checks): runs
  // the three-pillar verification sweep (ledger / business / reconciliation),
  // records deduped findings, applies the auto-containment policy and
  // escalates overdue containments. The route self-throttles to the
  // configured finint.scan_interval_ms (default 5 min); every tick here keeps
  // the scheduled-rail heartbeat durable. Read-only verification by design.
  finint: `${APP_BASE}/api/cron/finint-watch`,
  // Settlement maturity rail (payment-routing hardening Phase 5, spec Route
  // D2): idempotent settlement-maturity sweep — delivery-gated hold-release
  // backstop (dispute window fully elapsed, no dispute / open refund blocks)
  // and Curlec Route transfer-evidence reconciliation (T7 provider-settlement
  // postings). The route self-throttles to ~5 min; every tick here keeps the
  // rail durable. Provider calls run outside DB transactions.
  settlement: `${APP_BASE}/api/cron/settlement-maturity`,
  // PHASE 2C (video): lightweight stuck-video reconciliation rail (spec §13)
  // — bounded to ≤25 provider re-fetches per tick for videos whose last sync
  // is >10 min old (the route self-throttles further). Webhooks stay primary;
  // this rail only rescues delayed/missed events. The scheduler tick does
  // ONLY this thin HTTP call — provider I/O runs inside the route.
  videoreconcile: `${APP_BASE}/api/cron/video-reconcile`,
  // No-fulfilment auto-cancel rail (2026-12-21, industry ship-by enforcement):
  // paid orders with zero fulfilment progress past the buyer-protection
  // deadline + buffer are force-cancelled with a FULL automatic buyer refund
  // through the audited C3 chain (lib/cancel-refund-chain.ts). The route
  // self-throttles to 60s; candidates close the window at genuine shipment or
  // courier collection (first-scan rule). Legacy pre-clock orders get their
  // deadline computed from paidAt — no unfulfilled paid order survives
  // forever. Seller demerit + notifications recorded per cancel.
  autocancel: `${APP_BASE}/api/cron/auto-cancel`,
};

/** Extract one {ok, detail?} check verdict from a tick outcome (G4.6 —
 *  the health-watch route returns HTTP 200 with ok:false INSIDE the data). */
function outcomeCheck(o: Record<string, unknown> | null, name: string): { ok: boolean | null; detail: string | null } {
  if (!o) return { ok: null, detail: null };
  const v = o[name];
  if (v != null && typeof v === "object" && "ok" in v) {
    const c = v as { ok: unknown; detail?: unknown };
    return { ok: c.ok === true, detail: typeof c.detail === "string" ? c.detail : null };
  }
  return { ok: null, detail: null };
}

async function tick(kind: Kind) {
  const st = state.endpoints[kind];
  st.lastTickAt = new Date().toISOString();
  st.ticks++;
  try {
    const res = await fetch(ROUTES[kind], {
      method: "POST",
      headers: { ...(CRON_SECRET ? { "x-cron-secret": CRON_SECRET } : {}) },
      signal: AbortSignal.timeout(TICK_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as
      | { data?: Record<string, unknown>; error?: { code?: string; message?: string } }
      | null;
    if (!res.ok) {
      const errCode = body?.error?.code ? ` ${body.error.code}` : "";
      st.consecutiveFailures++;
      st.lastError = `HTTP ${res.status}${errCode}`;
      if (st.consecutiveFailures >= 2) alert("TICK_FAILED", `${kind}: ${st.lastError} ×${st.consecutiveFailures} consecutive`);
    } else {
      st.consecutiveFailures = 0;
      st.lastError = null;
      st.lastSuccessAt = new Date().toISOString();
      st.lastOutcome = body?.data ?? null;
      if (kind === "expiry") {
        const backlog = Number(st.lastOutcome?.remainingBacklog ?? 0);
        if (backlog > BACKLOG_ALERT_THRESHOLD) alert("BACKLOG_HIGH", `expiry backlog ${backlog} > ${BACKLOG_ALERT_THRESHOLD}`);
      } else if (kind === "refund") {
        const failed = Number(st.lastOutcome?.failed ?? 0);
        const unknown = Number(st.lastOutcome?.unknown ?? 0);
        if (failed + unknown >= REFUND_STUCK_ALERT_THRESHOLD) {
          alert("REFUND_STUCK", `refund cases failed=${failed} unknown=${unknown} — operator review (docs/late-payment-refund-runbook.md)`);
        }
      } else if (kind === "webhook") {
        // C2.8: a persistently large pending backlog means seller endpoints
        // are not accepting deliveries — surface it for operator review.
        const backlog = Number(st.lastOutcome?.remainingBacklog ?? 0);
        if (backlog > BACKLOG_ALERT_THRESHOLD) alert("WEBHOOK_BACKLOG_HIGH", `webhook delivery backlog ${backlog} > ${BACKLOG_ALERT_THRESHOLD} (failing seller endpoints?)`);
      } else if (kind === "health") {
        // G4.6: the health-watch route answers HTTP 200 with the verdict inside
        // the payload — a degraded live/ready check must PAGE, not silently
        // record green ticks (same throttled alert ring as every other alert).
        const live = outcomeCheck(st.lastOutcome, "live");
        const ready = outcomeCheck(st.lastOutcome, "ready");
        const parts: string[] = [];
        if (live.ok === false) parts.push(`live: ${live.detail ?? "not ok"}`);
        if (ready.ok === false) parts.push(`ready: ${ready.detail ?? "not ok"}`);
        if (parts.length > 0) alert("HEALTH_DEGRADED", `health-watch degraded — ${parts.join(" | ")}`);
      } else if (kind === "finint") {
        // finint spec §5 CRITICAL response: open critical financial incidents
        // must notify authorised administrators — the route answers HTTP 200
        // with the verdict inside the payload, so PAGE here (throttled ring).
        const openCritical = Number(st.lastOutcome?.openCritical ?? 0);
        if (openCritical > 0) {
          alert("FININT_CRITICAL", `financial-integrity watchdog: ${openCritical} open CRITICAL incident(s) — Admin → Financial Integrity (containments applied; payouts held where policy requires)`);
        }
        const errored = st.lastOutcome?.errored === true;
        if (errored) {
          alert("FININT_DEGRADED", "financial-integrity watchdog scan recorded check errors — an errored check is NOT a pass (Admin → Financial Integrity)");
        }
      }
      // analytics tick: no special alerting — outcome (purged/remaining/queue)
      // is visible in lastOutcome + the tick records cron.analytics.last.
    }
  } catch (e) {
    st.consecutiveFailures++;
    st.lastError = e instanceof Error ? e.message : String(e);
    if (st.consecutiveFailures >= 2) alert("TICK_UNREACHABLE", `${kind}: ${st.lastError} ×${st.consecutiveFailures} consecutive`);
  }
  saveState();
}

// --- SANDBOX PROCESS SUPERVISOR (see file header; opt-in via DEV_SUPERVISOR=1). ---
let devChild: ReturnType<typeof spawn> | null = null;
let devSpawns = 0;
let hubChild: ReturnType<typeof spawn> | null = null;
let hubSpawns = 0;
// G6.4c: respawn only after TWO consecutive failed probes (≈30 s of real
// downtime at the 15 s supervisor cadence). A single failed probe is
// indistinguishable from a load spike (recompile + remote-DB contention);
// acting on one produced duplicate `next dev` spawns that raced the live
// server for port 3000 (EADDRINUSE) and truncated dev.log via their own
// `tee`. Both probes now also use a 4 s timeout (see devServerAnswering).
async function devServerAnswering(): Promise<boolean> {
  try {
    // G6.4c: 4 s timeout (was 1.5 s) — /api/sf/app-config latency regularly
    // spikes to 300 ms+ under Turbopack-recompile + remote-DB (Supabase)
    // load; a 1.5 s probe produced false "server down" verdicts and spawned
    // duplicate `next dev` instances (the EADDRINUSE at the head of dev.log).
    await fetch("http://127.0.0.1:3000/api/sf/app-config", { signal: AbortSignal.timeout(4000) });
    return true;
  } catch {
    return false;
  }
}
/** Chat-hub liveness: the socket.io engine answers the polling handshake on
 * :3003. A single probe suffices — the hub's SPLIT-BRAIN guard exits the whole
 * process if EITHER listener (public :3003 / relay :3103) fails, so it can
 * never linger half-alive. */
async function chatHubAnswering(): Promise<boolean> {
  try {
    const res = await fetch("http://127.0.0.1:3003/?EIO=4&transport=polling", { signal: AbortSignal.timeout(4000) });
    return res.ok;
  } catch {
    return false;
  }
}
let devProbeFailures = 0;
let hubProbeFailures = 0;

/** True while the Update Center holds the chat hub down for deployment
 *  headroom ("Pause for deployment", 2026-12-09 — service-holds.json
 *  {chat:{active:true}}). While held, this supervisor must NOT heal :3003:
 *  the pause is deliberate (release builds need ~2.6 GB free) and reviving
 *  the hub would silently undo it. Read errors → false (a missing/unreadable
 *  hold file must never wedge healing). NOTE: the deployment root lives
 *  OUTSIDE the project tree — same default as
 *  src/lib/update-center/config.ts. */
function chatHoldActive(): boolean {
  try {
    const root = resolve(
      process.env.DEPLOYMENT_ROOT ?? join(import.meta.dir, "..", "..", "..", ".nomofee-deployments")
    );
    const raw = readFileSync(join(root, "state", "service-holds.json"), "utf8");
    const holds = JSON.parse(raw) as Record<string, { active?: unknown }>;
    return holds?.chat?.active === true;
  } catch {
    return false;
  }
}
async function superviseDevServer(): Promise<void> {
  if (DEV_SUPERVISOR !== "1") return;
  if (await devServerAnswering()) {
    devProbeFailures = 0;
    return;
  }
  devProbeFailures++;
  if (devProbeFailures < 2) return; // one failed probe ≠ down — wait for the next cycle
  // Still booting? Give the existing child time before judging it dead.
  if (devChild && devChild.exitCode === null) return;
  devSpawns++;
  if (devSpawns > 50) return; // hard cap: never fork-bomb a broken build
  devProbeFailures = 0;
  // 2026-12-07 reboot fix: heal via ensure-preview-stack (detached rebuild →
  // start → supervisor, single-flighted by build lock + supervisor pidfile)
  // instead of spawning a full `bun run dev`. The old blunt spawn raced the
  // live dev server for :3002 (EADDRINUSE churn, dev.log/dev-supervisor.log
  // target switching) whenever :3000 went dark — e.g. during the ~2 min
  // post-reboot preview rebuild window this scheduler now runs inside of.
  console.log(`[dev-supervisor] port 3000 not answering twice in a row — triggering ensure-preview-stack heal (attempt ${devSpawns})`);
  try {
    devChild = spawn("/bin/sh", ["-c", "exec bun run scripts/ensure-preview-stack.ts >> /tmp/ensure-preview-heal.log 2>&1"], {
      // PORTABLE (2026-12-29): project root derived from this service's own
      // location (../../ from mini-services/expiry-scheduler) — no sandbox
      // path hardcode.
      cwd: resolve(import.meta.dir, "..", ".."),
      detached: true, // own process group — survives independently of this service
      stdio: "ignore", // redirected by the shell above
    });
    devChild.unref();
    devChild.on("error", (e) => console.error(`[dev-supervisor] heal spawn failed: ${e instanceof Error ? e.message : e}`));
  } catch (e) {
    console.error(`[dev-supervisor] heal spawn threw: ${e instanceof Error ? e.message : e}`);
  }
}

async function superviseChatHub(): Promise<void> {
  if (DEV_SUPERVISOR !== "1") return;
  // Headroom hold gate: a deliberately paused chat hub must stay down (the
  // hold is released by a deployment outcome/restart or a manual resume —
  // both of which revive the hub via ensure-mini-services themselves).
  if (chatHoldActive()) {
    hubProbeFailures = 0;
    return;
  }
  if (await chatHubAnswering()) {
    hubProbeFailures = 0;
    return;
  }
  hubProbeFailures++;
  if (hubProbeFailures < 2) return; // same two-probe rule as the dev server
  // Still booting? Give the existing child time before judging it dead.
  if (hubChild && hubChild.exitCode === null) return;
  hubSpawns++;
  if (hubSpawns > 50) return; // hard cap: never fork-bomb a broken build
  hubProbeFailures = 0;
  // 2026-12-07 reboot fix: heal via ensure-mini-services (bun install + bun
  // run dev, port-probed single-flight) instead of a bare `bun run dev` in
  // chat-service — after a platform reboot the service's node_modules is
  // WIPED, so a bare run crashes on the missing socket.io import forever.
  console.log(`[dev-supervisor] chat hub :3003 not answering twice in a row — triggering ensure-mini-services heal (attempt ${hubSpawns})`);
  try {
    hubChild = spawn("/bin/sh", ["-c", "exec bun run scripts/ensure-mini-services.ts >> /tmp/ensure-mini-heal.log 2>&1"], {
      // PORTABLE (2026-12-29): project root derived from this service's own
      // location (../../ from mini-services/expiry-scheduler) — no sandbox
      // path hardcode.
      cwd: resolve(import.meta.dir, "..", ".."),
      detached: true, // own process group — survives independently of this service
      stdio: "ignore", // redirected by the shell above
    });
    hubChild.unref();
    hubChild.on("error", (e) => console.error(`[dev-supervisor] hub heal spawn failed: ${e instanceof Error ? e.message : e}`));
  } catch (e) {
    console.error(`[dev-supervisor] hub heal spawn threw: ${e instanceof Error ? e.message : e}`);
  }
}

function monitor() {
  const now = Date.now();
  // ALL 14 rails (2026-12-21 fix + auto-cancel build): the previous list
  // covered only 9 — fulfilment, finint, settlement and videoreconcile could
  // silently stop ticking without ever raising OVERDUE_SWEEP. The
  // autocancel rail (no-fulfilment force-cancel + full buyer refund) joined
  // 2026-12-21.
  for (const kind of [
    "expiry", "refund", "analytics", "affiliate", "sessions", "orders", "webhook",
    "health", "reviews", "fulfilment", "finint", "settlement", "videoreconcile", "autocancel",
  ] as Kind[]) {
    const st = state.endpoints[kind];
    if (st.lastSuccessAt) {
      const age = now - Date.parse(st.lastSuccessAt);
      if (age > OVERDUE_FACTOR * INTERVAL_MS) {
        alert("OVERDUE_SWEEP", `${kind}: no successful tick for ${Math.round(age / 1000)}s (> ${OVERDUE_FACTOR}× interval)`);
      }
    } else if (st.ticks > 2 && st.consecutiveFailures > 2) {
      alert("OVERDUE_SWEEP", `${kind}: never succeeded (${st.consecutiveFailures} consecutive failures)`);
    }
  }
}

// --- G4.6: optional metrics push (fill-later, OFF unless BOTH envs set). --
// Every 2nd tick (≈60 s at the default 30 s cadence): GET ${APP_BASE}/api/metrics
// with X-Metrics-Token, then POST the snapshot to METRICS_PUSH_URL (optional
// X-Push-Token). Bounded by 5 s AbortController timeouts on BOTH calls. Any
// failure → ONE structured warn log + a throttled METRICS_PUSH_FAILED alert
// ring entry (never crashes the tick, never alert-spams). Unset envs →
// completely inert (returns before the first network call).
const METRICS_PUSH_TIMEOUT_MS = 5_000;
let tickCount = 0;
async function pushMetricsSnapshot(): Promise<void> {
  if (!METRICS_PUSH_URL || !METRICS_TOKEN) return;
  let body = "";
  try {
    const fetchCtl = new AbortController();
    const fetchTimer = setTimeout(() => fetchCtl.abort(), METRICS_PUSH_TIMEOUT_MS);
    try {
      const res = await fetch(`${APP_BASE}/api/metrics`, {
        headers: { "x-metrics-token": METRICS_TOKEN },
        signal: fetchCtl.signal,
      });
      if (!res.ok) throw new Error(`metrics fetch HTTP ${res.status}`);
      body = await res.text();
    } finally {
      clearTimeout(fetchTimer);
    }
    const pushCtl = new AbortController();
    const pushTimer = setTimeout(() => pushCtl.abort(), METRICS_PUSH_TIMEOUT_MS);
    try {
      const res = await fetch(METRICS_PUSH_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(METRICS_PUSH_TOKEN ? { "x-push-token": METRICS_PUSH_TOKEN } : {}),
        },
        body,
        signal: pushCtl.signal,
      });
      if (!res.ok) throw new Error(`push HTTP ${res.status}`);
    } finally {
      clearTimeout(pushTimer);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    logStructured("warn", "metrics_push_failed", { error: msg.slice(0, 200) });
    alert("METRICS_PUSH_FAILED", `metrics push failed: ${msg}`);
  }
}

// --- Boot: catch-up when the previous run's last success is older than one
// interval (missed scheduling window — mission Phase 1 req 7). ---
(async function boot() {
  const prev = state.endpoints.expiry.lastSuccessAt ?? state.endpoints.refund.lastSuccessAt;
  if (prev) {
    const missedFor = Date.now() - Date.parse(prev);
    if (missedFor > INTERVAL_MS) {
      alert("MISSED_INTERVAL", `scheduler was down ~${Math.round(missedFor / 1000)}s (last success ${prev}) — catch-up tick starting now`);
      await tick("expiry");
      await tick("refund");
      await tick("analytics");
      await tick("sessions");
      await tick("affiliate");
      await tick("orders");
      await tick("webhook");
      await tick("health");
      await tick("reviews");
      await tick("fulfilment");
      await tick("finint");
      await tick("settlement");
      await tick("videoreconcile");
      await tick("autocancel");
    }
  } else {
    // First boot ever — establish the recurring invocation immediately.
    await tick("expiry");
    await tick("refund");
    await tick("analytics");
    await tick("sessions");
    await tick("affiliate");
    await tick("orders");
    await tick("webhook");
    await tick("health");
    await tick("reviews");
    await tick("fulfilment");
    await tick("finint");
    await tick("settlement");
      await tick("videoreconcile");
      await tick("autocancel");
  }
  setInterval(() => {
    tick("expiry");
    tick("refund");
    tick("analytics");
    tick("affiliate");
    tick("sessions");
    tick("orders");
    tick("webhook");
    tick("health");
    tick("reviews");
    tick("fulfilment");
    tick("finint");
    tick("settlement");
    // 2026-12-21 fix: videoreconcile was only ever ticked in the boot
    // catch-up block, never in the recurring loop — after a restart the rail
    // ran exactly once and then went dormant (stuck videos never rescued).
    tick("videoreconcile");
    // 2026-12-21: no-fulfilment auto-cancel rail (force-cancel + full buyer
    // refund through the audited C3 chain; route self-throttles to 60s).
    tick("autocancel");
    monitor();
    // G4.6: metrics push on every 2nd tick (≈60 s at the default cadence).
    // Inert unless METRICS_PUSH_URL + METRICS_TOKEN are both configured.
    if (++tickCount % 2 === 0) void pushMetricsSnapshot();
    saveState();
  }, INTERVAL_MS);
})();

// --- Status endpoint (GET / on port 3005). Never exposes the secret. ---
// SECURITY_AUDIT (Tier-2 hardening): bound to LOOPBACK only — this is an ops
// introspection surface (tick counters, supervisor state), not a public API.
// Caddy never forwards XTransformPort 3005, so nothing legitimate ever reached
// it from off-host; the bind now makes that a network-level fact.
//
// SPLIT-BRAIN GUARD (3-stage audit fix W1-1, 2026-12-14): when the status
// port is held by ANOTHER process, Bun.serve throws EADDRINUSE. The observed
// failure mode under `bun --hot`: that throw surfaced as a module-level error
// and the process STAYED ALIVE — ticking all 12 cron rails beside the live
// instance (duplicate sweeps + last-writer-wins state.json clobbering). In-
// process hot reloads never throw here (the runtime swaps the old server
// itself), so a throw ALWAYS means a duplicate instance: exit loudly, the
// same discipline as chat-service.
try {
  Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  fetch(req) {
    const url = new URL(req.url);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/status")) {
      return Response.json({
        data: {
          // spread FIRST so the live constants below always win over any
          // persisted state copies (TS2783: duplicate-key overwrite warning)
          ...state,
          service: "expiry-scheduler",
          role: "recurring invocation for /api/cron/expiry-sweep + /api/cron/refund-reconcile + /api/cron/analytics-tick + /api/cron/affiliate-tick + /api/cron/order-maintenance + /api/cron/webhook-delivery + /api/cron/health-watch + /api/cron/finint-watch",
          appBase: APP_BASE,
          intervalMs: INTERVAL_MS,
          secretConfigured: Boolean(CRON_SECRET), // the secret itself is never exposed
          // G4.6: optional fan-out armed-state (booleans only — URLs/tokens are
          // never exposed). Both false here = zero webhook/push network calls.
          alertWebhook: { configured: Boolean(ALERT_WEBHOOK_URL) },
          metricsPush: { configured: Boolean(METRICS_PUSH_URL && METRICS_TOKEN), everyNthTick: 2 },
          devSupervisor: {
            enabled: DEV_SUPERVISOR === "1",
            spawns: devSpawns,
            childRunning: devChild != null && devChild.exitCode === null,
            chatHub: {
              spawns: hubSpawns,
              childRunning: hubChild != null && hubChild.exitCode === null,
            },
          },
        },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
  });
} catch (err) {
  console.error(`[expiry-scheduler] FATAL: status listener :${PORT} could not bind (${err instanceof Error ? err.message : String(err)}) — a duplicate instance holds the port. Exiting instead of ticking beside it.`);
  process.exit(1);
}
console.log(`[expiry-scheduler] listening on :${PORT}; interval ${INTERVAL_MS}ms; app ${APP_BASE}; secret ${CRON_SECRET ? "configured" : "not configured (dev-open)"}; dev-supervisor ${DEV_SUPERVISOR === "1" ? "ON" : "off"}`);

// Supervisor loop — starts AFTER the status server so a reload never leaves
// the port answerless; runs whether or not the boot ticks succeed.
if (DEV_SUPERVISOR === "1") {
  setInterval(() => {
    void superviseDevServer();
    void superviseChatHub();
  }, 15_000);
  void superviseDevServer();
  void superviseChatHub();
}

// [g4-supervisor-activate] force hot-reload marker (2026-11-13; refreshed by 4-b G4.6 observability wiring — health rail + alert webhook + metrics push)

// [g4-6b-nudge] hot-reload nudge: re-runs superviseDevServer() (dev server :3000 died ~15:20 — respawn via the built-in supervisor, not a manual restart)
