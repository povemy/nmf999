/**
 * update-center/health.ts — application-level service probes for the
 * Update Center monitor (and the deployment runner's verification stage).
 *
 * Design (task §2-B/§4-STAGE 8: "port availability alone is not sufficient"):
 *   • app (:3000)  — HTTP GET /api/health/live (process-level, no DB) must
 *                    answer 200 with a JSON body. Latency measured.
 *   • dev  (:3002) — same probe; in production this service is EXPECTED
 *                    OFFLINE. Online → status "expected_offline" flipped to
 *                    a WARNING (never counted as a normal healthy service).
 *   • chat (:3003) — socket.io handshake probe: GET
 *                    /socket.io/?EIO=4&transport=polling must answer 200
 *                    with a session id ("sid") — proof the socket server is
 *                    accepting real handshakes, not just holding the port.
 *   • scheduler (:3005) — TWO signals: (1) its HTTP status page on :3005
 *                    (process alive), (2) the durable DB heartbeat — the
 *                    `cron.expiry_sweep.last` Setting row every cron route
 *                    writes on each tick (proves ticks actually FLOW). Both
 *                    must be current for "online"; process-only → degraded.
 *
 * Every probe is bounded (3s connect + 5s total) and never throws.
 */
import { db } from "../../db";
import type { UpdateServiceStatus } from "../../types/api-contract";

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
  const r = await httpProbe("http://127.0.0.1:3002/api/health/live");
  const offline = !r.ok && r.status == null;
  return {
    id: "dev",
    name: "Development Server",
    port: 3002,
    // Offline is the EXPECTED production state — reported as expected_offline
    // (a GOOD state), not "offline" (which reads as failure for prod ports).
    status: offline ? "expected_offline" : "online",
    healthy: offline,
    latencyMs: r.ok ? r.ms : null,
    detail: offline
      ? "No listener on :3002 — correct for production"
      : r.ok
        ? `GET /api/health/live → 200 (${r.ms} ms)`
        : `Listener on :3002 answered HTTP ${r.status}`,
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
  return {
    id: "chat",
    name: "Chat Hub",
    port: 3003,
    status: handshakeOk ? "online" : r.status != null ? "degraded" : "offline",
    healthy: handshakeOk,
    latencyMs: r.ok ? r.ms : null,
    detail: handshakeOk
      ? `socket.io handshake accepted (${r.ms} ms)`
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
  const status: UpdateServiceStatus["status"] =
    processAlive && ticksFlowing ? "online" : processAlive ? "degraded" : "offline";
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
          : "no status-page listener on :3005",
    checkedAt,
  };
}

/** Probe all four services (parallel). Never throws. */
export async function probeAllServices(): Promise<{
  services: UpdateServiceStatus[];
  checkedAt: string;
  productionHealthy: boolean;
}> {
  const [app, dev, chat, scheduler] = await Promise.all([probeApp(), probeDev(), probeChat(), probeScheduler()]);
  const services = [app, dev, chat, scheduler];
  const productionHealthy = app.healthy && chat.healthy && scheduler.healthy;
  return { services, checkedAt: new Date().toISOString(), productionHealthy };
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
    devOffline: dev.status === "expected_offline",
  };
}
