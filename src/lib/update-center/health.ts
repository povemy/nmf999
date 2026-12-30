/**
 * update-center/health.ts — application-level service probes for the
 * Update Center monitor (and the deployment runner's verification stage).
 *
 * Design (task §2-B/§4-STAGE 8: "port availability alone is not sufficient"):
 *   • app (:3000)  — HTTP GET /api/health/live (process-level, no DB) must
 *                    answer 200 with a JSON body. Latency measured.
 *   • dev  (:3002) — same probe. OFFLINE reports a plain red "offline"
 *                    (operator request 2026-12-09: a down service must read
 *                    as down, not as a green "expected" state); the hold
 *                    banner on the tile explains a deliberate stop. Online
 *                    stays a WARNING (it should be offline in production).
 *   • chat (:3003) — socket.io handshake probe: GET
 *                    /socket.io/?EIO=4&transport=polling must answer 200
 *                    with a session id ("sid") — proof the socket server is
 *                    accepting real handshakes, not just holding the port.
 *                    Offline + an active headroom hold → amber "held"
 *                    (deliberate pause, auto-resume promise) instead of red.
 *   • scheduler (:3005) — TWO signals: (1) its HTTP status page on :3005
 *                    (process alive), (2) the durable DB heartbeat — the
 *                    `cron.expiry_sweep.last` Setting row every cron route
 *                    writes on each tick (proves ticks actually FLOW). Both
 *                    must be current for "online"; process-only → degraded.
 *                    Down + an active headroom hold → amber "held".
 *
 * Every probe is bounded (3s connect + 5s total) and never throws.
 */
import { db } from "../db";
import type { DevServerHoldStatus, ServiceHoldStatus, UpdateServiceStatus } from "../types/api-contract";
import { readDevServerHold } from "./dev-server";
import { readServiceHolds } from "./service-holds";

const PROBE_TIMEOUT_MS = 5000;

async function httpProbe(url: string): Promise<{ ok: boolean; ms: number; status: number | null; body: string }> {
  const t0 = Date.now();
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
    const body = (await res.text()).slice(0, 400);
    clearTimeout(timer);
    return { ok: res.ok, ms: Date.now() - t0, status: res.status, body };
  } catch {
    return { ok: false, ms: Date.now() - t0, status: null, body: "" };
  }
}

/** The scheduler's DB heartbeat: the freshest `cron.*` Setting row. Every
 *  cron route UPSERTS its Setting on each tick, and the row's updatedAt
 *  column advances with it — payload-shape-independent and durable (this is
 *  the same signal /api/health/scheduler reads). */
async function schedulerHeartbeat(): Promise<{ key: string; at: Date } | null> {
  try {
    const rows = await db.setting.findMany({
      where: { key: { startsWith: "cron." } },
      select: { key: true, updatedAt: true },
    });
    let freshest: { key: string; at: Date } | null = null;
    for (const row of rows) {
      const at = row.updatedAt;
      if (!freshest || at > freshest.at) freshest = { key: row.key, at };
    }
    return freshest;
  } catch {
    return null;
  }
}

/** Heartbeat fresh if recorded within 3× the scheduler's 30s cadence. */
function heartbeatFresh(h: { key: string; at: Date } | null): boolean {
  if (!h) return false;
  return Date.now() - h.at.getTime() < 90_000;
}

async function probeApp(): Promise<UpdateServiceStatus> {
  const checkedAt = new Date().toISOString();
  const r = await httpProbe("http://127.0.0.1:3000/api/health/live");
  return {
    id: "app",
    name: "Production Application",
    port: 3000,
    status: r.ok ? "online" : r.status != null ? "degraded" : "offline",
    healthy: r.ok,
    latencyMs: r.ok ? r.ms : null,
    detail: r.ok
      ? `GET /api/health/live → 200 (${r.ms} ms)`
      : r.status != null
        ? `GET /api/health/live → HTTP ${r.status}`
        : "no HTTP answer on :3000",
    checkedAt,
  };
}

async function probeDev(): Promise<UpdateServiceStatus> {
  const checkedAt = new Date().toISOString();
  // PORTABILITY (2026-12-30): the dev tier's port is layout-dependent — the
  // sandbox chain runs it beside the :3000 production preview on :3002
  // (default), while a local `dev:local` host runs it AS the app on :3000
  // (package.json dev:local exports SM_DEV_PORT=3000 so this probe follows).
  const devPort = Number(process.env.SM_DEV_PORT ?? 3002);
  const r = await httpProbe(`http://127.0.0.1:${devPort}/api/health/live`);
  const offline = !r.ok && r.status == null;
  const hold: DevServerHoldStatus | null = readDevServerHold();
  return {
    id: "dev",
    name: "Development Server",
    port: devPort,
    // Operator decision (2026-12-09): offline reads as DOWN (red) — the tile
    // footer/banner carries the "deliberately held for deployment" context.
    // Production posture is unchanged elsewhere (verificationSnapshot still
    // treats an offline dev server as the correct production state).
    status: offline ? "offline" : "online",
    healthy: false,
    latencyMs: r.ok ? r.ms : null,
    detail: offline
      ? hold?.active
        ? `No listener on :${devPort} — held for deployment headroom (supervisor-enforced stop)`
        : `No listener on :${devPort} — not running (the dev supervisor should bring it back within ~30 s)`
      : r.ok
        ? `GET /api/health/live → 200 (${r.ms} ms)`
        : `Listener on :${devPort} answered HTTP ${r.status}`,
    checkedAt,
    warning: offline
      ? undefined
      : "The development server is RUNNING — it should be offline in production. Stop it (`bun run dev` process) to match the production posture.",
  };
}

async function probeChat(): Promise<UpdateServiceStatus> {
  const checkedAt = new Date().toISOString();
  const r = await httpProbe("http://127.0.0.1:3003/socket.io/?EIO=4&transport=polling");
  const handshakeOk = r.ok && r.body.includes('"sid"');
  const hold: ServiceHoldStatus | null = readServiceHolds().chat;
  const heldDown = !handshakeOk && r.status == null && !!hold?.active;
  return {
    id: "chat",
    name: "Chat Hub",
    port: 3003,
    status: handshakeOk ? "online" : heldDown ? "held" : r.status != null ? "degraded" : "offline",
    healthy: handshakeOk,
    latencyMs: r.ok ? r.ms : null,
    detail: handshakeOk
      ? `socket.io handshake accepted (${r.ms} ms)`
      : heldDown
        ? `Paused for deployment headroom${hold?.requestedBy ? ` by ${hold.requestedBy}` : ""} — resumes automatically when the deployment outcome is noted (or on manual resume)`
        : r.status != null
          ? `socket.io handshake probe → HTTP ${r.status}`
          : "no socket.io listener on :3003",
    checkedAt,
  };
}

async function probeScheduler(): Promise<UpdateServiceStatus> {
  const checkedAt = new Date().toISOString();
  const [http, heartbeat] = await Promise.all([
    httpProbe("http://127.0.0.1:3005/"),
    schedulerHeartbeat(),
  ]);
  const processAlive = http.ok || http.status != null;
  const ticksFlowing = heartbeatFresh(heartbeat);
  const hold: ServiceHoldStatus | null = readServiceHolds().scheduler;
  const heldDown = !processAlive && !!hold?.active;
  const status: UpdateServiceStatus["status"] =
    processAlive && ticksFlowing ? "online" : processAlive ? "degraded" : heldDown ? "held" : "offline";
  const ageSec = heartbeat ? Math.round((Date.now() - heartbeat.at.getTime()) / 1000) : null;
  return {
    id: "scheduler",
    name: "Scheduler / Cron Rail",
    port: 3005,
    status,
    healthy: processAlive && ticksFlowing,
    latencyMs: http.ok ? http.ms : null,
    detail:
      processAlive && ticksFlowing
        ? `status page up + ${heartbeat!.key} heartbeat ${ageSec}s old`
        : processAlive
          ? `status page up but cron heartbeat is ${heartbeat ? `${ageSec}s old` : "missing"} (ticks not flowing)`
          : heldDown
            ? `Paused for deployment headroom${hold?.requestedBy ? ` by ${hold.requestedBy}` : ""} — cron ticks paused, sweeps catch up after resume`
            : "no status-page listener on :3005",
    checkedAt,
  };
}

/** Probe all four services (parallel). Never throws. `productionPaused`
 *  distinguishes a deliberate headroom pause (chat/scheduler held) from an
 *  unexpected outage — the UI badge shows amber instead of red for it. */
export async function probeAllServices(): Promise<{
  services: UpdateServiceStatus[];
  checkedAt: string;
  productionHealthy: boolean;
  productionPaused: boolean;
}> {
  const [app, dev, chat, scheduler] = await Promise.all([probeApp(), probeDev(), probeChat(), probeScheduler()]);
  const services = [app, dev, chat, scheduler];
  const productionHealthy = app.healthy && chat.healthy && scheduler.healthy;
  const holds = readServiceHolds();
  const productionPaused = !!(holds.chat?.active || holds.scheduler?.active);
  return { services, checkedAt: new Date().toISOString(), productionHealthy, productionPaused };
}

/** Compact verdict used by the runner's verification stage (STAGE 8). */
export async function verificationSnapshot(): Promise<{
  appHealthy: boolean;
  chatHealthy: boolean;
  schedulerHealthy: boolean;
  devOffline: boolean;
}> {
  const [app, chat, scheduler] = await Promise.all([probeApp(), probeChat(), probeScheduler()]);
  const dev = await probeDev();
  return {
    appHealthy: app.healthy,
    chatHealthy: chat.healthy,
    schedulerHealthy: scheduler.healthy,
    // Production posture: anything but "online" counts as offline (the probe
    // now reports a down dev server as plain "offline"; "expected_offline"
    // is only kept in the contract for older payloads).
    devOffline: dev.status !== "online",
  };
}
