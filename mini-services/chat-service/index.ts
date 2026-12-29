// SHOPMESH chat hub — socket.io broadcast mini service (public port 3003 by
// default — see PORT/RELAY_PORT below for the env-driven deploy form).
// Persistence lives in the Next.js API routes; this service only relays
// events to rooms so shoppers & sellers see new messages instantly.
// Next API POSTs to /broadcast after saving a message.
//
// Room model:
//   thread:{threadId} — every open conversation (message fan-out to both parties)
//   user:{userId}     — per-user inbox feed (thread list refresh + NEW-thread push,
//                       so a seller sees a brand-new conversation without a reload)
//
// SPLIT-BRAIN GUARD: this process owns BOTH the public socket port (default
// 3003 — env PORT) and the internal relay port (default 3103 — env
// RELAY_PORT). If either port is taken (a stale duplicate
// instance), the servers emit "error" and we EXIT immediately — a half-alive
// instance (relay without sockets, or sockets without relay) silently drops
// every message, which is exactly the "messages only arrive after refresh"
// bug a duplicate `bun --hot` process caused. Loud failure beats silent loss.
//
// ---------------------------------------------------------------------------
// F-06 REMEDIATION — authenticated connections, authorized rooms, sealed relay.
// ---------------------------------------------------------------------------
//   • CONNECTION AUTH: every socket must present a session token in the
//     handshake (auth: { token }); the AUTHORITATIVE app validates it via
//     POST {APP_BASE}/api/chat/hub-auth. Unauthenticated sockets are
//     disconnected immediately — room-id secrecy is no longer the only
//     confidentiality control.
//   • ROOM AUTHORIZATION: every "join" batch is validated the same way
//     (user rooms: own id only; thread rooms: participant only). The hub
//     joins the socket ONLY to the rooms the app allows.
//   • RELAY SECRET: POST /broadcast on :3103 requires the x-chat-relay-secret
//     header matching CHAT_RELAY_SECRET (timing-safe). Production without the
//     secret rejects every broadcast (fail closed); dev uses the documented
//     public fallback so sandbox rails keep working.
//   • The hub stays persistence-free on purpose (the Next API remains the
//     single source of truth); authorization is delegated to it.
// ---------------------------------------------------------------------------
import { createServer } from "http";
import { createHash, timingSafeEqual } from "crypto";
import { readFileSync } from "fs";
import { Server } from "socket.io";

/** Authoritative app base (the Next server). Server-to-server on localhost. */
const APP_BASE = process.env.CHAT_APP_BASE_URL ?? "http://127.0.0.1:3000";

// --- G4 deploy-readiness (single-host cPanel shape, 2026-11-13) --------------
// The two listener ports are ENV-DRIVEN with byte-identical defaults:
//   • PORT       — the PUBLIC socket.io listener. cPanel/Passenger assigns
//                  this via its standard PORT env var when the hub runs as a
//                  Node.js app from the compiled chat-hub.cjs artifact
//                  (package.json build:deploy / README). Unset → 3003 (the
//                  sandbox Caddy gateway form /?XTransformPort=3003).
//   • RELAY_PORT — the internal :broadcast relay the Next API calls via
//                  CHAT_HUB_RELAY_URL (default http://127.0.0.1:3103/broadcast).
// Empty/garbage values fall back to the defaults instead of binding port 0.
function envPort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const n = Number(raw);
  return n > 0 && n < 65536 ? n : fallback;
}
const PORT = envPort("PORT", 3003);
const RELAY_PORT = envPort("RELAY_PORT", 3103);
const TOKEN_RE = /^[a-f0-9]{16,128}$/i;
/** Per-socket join-event throttle: burst of 30, then 1 per 500 ms sustained. */
const JOIN_BURST = 30;
/** Refill cadence for the lazy join token bucket (D2) — 1 join per 500 ms. */
const JOIN_REFILL_MS = 500;

/** F-06 fail-closed relay secret (see header). */
function relaySecret(): string | null {
  const s = process.env.CHAT_RELAY_SECRET;
  if (s && s.length > 0) return s;
  return process.env.NODE_ENV === "production" ? null : "sm_chat_relay_dev";
}

function secretMatches(presented: string, secret: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// PART 3 OBSERVABILITY (2026-12-16) — bounded first-party hub metrics.
// ---------------------------------------------------------------------------
// The app's /api/metrics token-gates its JSON telemetry; until now the chat
// hub (Socket.IO) had NO metrics surface at all — the Part 3 observability
// audit gap. This block adds process-lifetime counters + gauges + cheap
// samplers, served on the INTERNAL relay listener (:3103, loopback-only,
// not gateway-routed) as GET /metrics with the SAME token posture as the
// app's endpoint (X-Metrics-Token; fail-closed 503 when unconfigured).
//
// Bounded-by-construction (mirrors lib/metrics.ts rules):
//   - fixed key set (no cardinality growth), ring buffers capped at 256/60,
//   - NO payloads, NO room names, NO tokens, NO socket ids in any metric,
//   - samplers are unref'd timers, one per process (hot-reload-safe via
//     globalThis, same pattern as the app's process.__ltMetrics),
//   - the handler never throws into the relay (a metrics failure must
//     never break the business broadcast path).
const PROJECT_ENV = new URL("../../.env", import.meta.url).pathname;
function readProjectEnv(): Record<string, string> {
  try {
    const txt = readFileSync(PROJECT_ENV, "utf8");
    const out: Record<string, string> = {};
    for (const line of txt.split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && m[1] !== undefined) out[m[1]] = (m[2] ?? "").replace(/^["']|["']$/g, "");
    }
    return out;
  } catch {
    return {};
  }
}
const projectEnv = readProjectEnv();
// Same resolution order as the scheduler's CRON_SECRET: own env first, then
// the project .env (Bun only auto-loads .env from THIS service's cwd).
const METRICS_TOKEN = process.env.CHAT_METRICS_TOKEN || projectEnv["METRICS_TOKEN"] || "";

type HubMetrics = {
  startedAt: string;
  connections: number;
  disconnects: number;
  connectedNow: number;
  connectedMax: number;
  handshakeRejects: number;
  joins: number;
  joinDenied: number;
  broadcasts: number;
  broadcastTargets: number;
  relayRejects: number;
  roomsNow: number;
  lagRing: number[];
  memRing: Array<{ ts: string; rssMb: number; heapUsedMb: number }>;
};
const M: HubMetrics = ((globalThis as { __chatHubMetrics?: HubMetrics }).__chatHubMetrics ??= {
  startedAt: new Date().toISOString(),
  connections: 0,
  disconnects: 0,
  connectedNow: 0,
  connectedMax: 0,
  handshakeRejects: 0,
  joins: 0,
  joinDenied: 0,
  broadcasts: 0,
  broadcastTargets: 0,
  relayRejects: 0,
  roomsNow: 0,
  lagRing: [],
  memRing: [],
});

// Samplers (unref'd, hot-reload-safe singleton via globalThis state).
if (!(globalThis as { __chatHubSamplers?: boolean }).__chatHubSamplers) {
  (globalThis as { __chatHubSamplers?: boolean }).__chatHubSamplers = true;
  let expected = Date.now() + 250;
  const lagTimer = setInterval(() => {
    const now = Date.now();
    M.lagRing.push(Math.max(0, now - expected));
    if (M.lagRing.length > 256) M.lagRing.shift();
    expected = now + 250;
  }, 250);
  const memTimer = setInterval(() => {
    const mu = process.memoryUsage();
    M.memRing.push({
      ts: new Date().toISOString(),
      rssMb: Math.round((mu.rss / 1048576) * 10) / 10,
      heapUsedMb: Math.round((mu.heapUsed / 1048576) * 10) / 10,
    });
    if (M.memRing.length > 60) M.memRing.shift();
  }, 1000);
  const roomTimer = setInterval(() => {
    try {
      M.roomsNow = io.sockets.adapter.rooms.size;
    } catch {
      /* adapter not ready — keep last value */
    }
  }, 5000);
  lagTimer.unref?.();
  memTimer.unref?.();
  roomTimer.unref?.();
}

function lagStats(): { lastMs: number; p95Ms: number; maxMs: number; samples: number } {
  if (M.lagRing.length === 0) return { lastMs: 0, p95Ms: 0, maxMs: 0, samples: 0 };
  const sorted = [...M.lagRing].sort((a, b) => a - b);
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
  return { lastMs: M.lagRing[M.lagRing.length - 1] ?? 0, p95Ms: p95, maxMs: sorted[sorted.length - 1] ?? 0, samples: M.lagRing.length };
}

function hubMetricsSnapshot() {
  const mem = M.memRing.length ? M.memRing[M.memRing.length - 1] : null;
  const mu = process.memoryUsage();
  return {
    service: "chat-hub",
    ts: new Date().toISOString(),
    uptimeSec: Math.round(process.uptime()),
    process: {
      pid: process.pid,
      rssMb: mem?.rssMb ?? Math.round((mu.rss / 1048576) * 10) / 10,
      heapUsedMb: mem?.heapUsedMb ?? Math.round((mu.heapUsed / 1048576) * 10) / 10,
    },
    sockets: {
      connectionsTotal: M.connections,
      disconnectsTotal: M.disconnects,
      connectedNow: M.connectedNow,
      connectedMax: M.connectedMax,
      handshakeRejects: M.handshakeRejects,
    },
    rooms: { now: M.roomsNow },
    joins: { total: M.joins, denied: M.joinDenied },
    relay: { broadcasts: M.broadcasts, broadcastTargets: M.broadcastTargets, rejects: M.relayRejects },
    eventLoopLag: lagStats(),
  };
}

/** Ask the authoritative app: is this token a live session, and which of these
 *  rooms may it join? Never throws — network failures DENY (fail closed). */
async function authorizeRooms(token: string, rooms: string[]): Promise<{ ok: boolean; allowed: string[] }> {
  try {
    const res = await fetch(`${APP_BASE}/api/chat/hub-auth`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, rooms }),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { ok: false, allowed: [] };
    const body = (await res.json().catch(() => ({}))) as { data?: { allowed?: string[] } };
    return { ok: true, allowed: Array.isArray(body.data?.allowed) ? body.data!.allowed! : [] };
  } catch {
    return { ok: false, allowed: [] };
  }
}

const httpServer = createServer();

// ------------------------------------------------------------------ G0.4 CORS
// Hub CORS is allowlist-driven for split hosting (G4: the browser connects
// from the STATIC tier's origin, not the hub's own host). Two modes:
//   • CHAT_CORS_ALLOWED_ORIGINS (or CORS_ALLOWED_ORIGINS) unset → reflect-any
//     ("origin: true") — the sandbox default. The gateway XTransformPort
//     forwarding makes the browser Origin legitimately differ from the hub's
//     own Host, so reflection is what keeps sandbox sockets connecting; the
//     hub carries no secrets and every socket must authenticate (F-06).
//   • Set (comma-separated bare origins) → STRICT allowlist: socket.io
//     rejects handshakes from any other origin. Set this in production.
function hubCorsOrigins(): string[] | true {
  const raw =
    process.env.CHAT_CORS_ALLOWED_ORIGINS ??
    process.env.CORS_ALLOWED_ORIGINS ??
    "";
  const list = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : true;
}

const io = new Server(httpServer, {
  // DO NOT change the path, it is used by Caddy to forward the request to the correct port
  path: "/",
  cors: {
    // See hubCorsOrigins(): allowlist when configured, reflect-any only in the
    // unset sandbox default.
    // SECURITY_AUDIT F-30: reflection no longer carries `credentials: true` —
    // the handshake auth token rides in the CONNECT payload (not cookies), so
    // a reflected origin gains nothing extra from credentialed CORS, while
    // `credentials: true` on a reflected-any origin is the textbook CSWSH
    // widening (any site's JS may open a cross-site socket WITH cookie
    // authority attached). Explicit allowlists keep credentials (split-tier
    // deployments that intentionally share the cookie session).
    origin: hubCorsOrigins(),
    credentials: hubCorsOrigins() !== true,
    methods: ["GET", "POST"],
  },
  // NOTE (F-06): authentication happens in the `connection` handler via the
  // socket.io CONNECT packet's auth payload (socket.handshake.auth.token) —
  // the engine-level allowRequest hook cannot see it (the payload is not a
  // query parameter). Unauthenticated sockets are disconnected in the
  // connection handler before they can join a single room, and joins are
  // independently authorized, so an unauthenticated socket is inert.
  pingTimeout: 60000,
  pingInterval: 25000,
});

function allowedRoom(r: unknown): r is string {
  return typeof r === "string" && (r.startsWith("thread:") || r.startsWith("user:"));
}

io.on("connection", (socket) => {
  console.log("[chat-hub] socket connected:", socket.id);
  M.connections++;
  M.connectedNow++;
  if (M.connectedNow > M.connectedMax) M.connectedMax = M.connectedNow;
  const tokenRaw = (socket.handshake.auth as { token?: unknown } | undefined)?.token;
  const token = typeof tokenRaw === "string" ? tokenRaw.trim().toLowerCase() : "";

  // F-06: an unauthenticated socket may not stay connected even without joins.
  if (!TOKEN_RE.test(token)) {
    M.handshakeRejects++;
    socket.disconnect(true);
    return;
  }
  // Validate the session against the authoritative app (fail closed).
  void authorizeRooms(token, []).then(({ ok }) => {
    if (!ok) {
      M.handshakeRejects++;
      console.log("[chat-hub] handshake token rejected by app:", socket.id);
      socket.disconnect(true);
    }
  });

  // Per-socket join throttle (abuse guard so one socket cannot hammer the
  // authorization endpoint through the hub).
  // PHASE 2 / D2: timestamp-based token bucket — replaces the previous
  // per-socket 500 ms setInterval refiller with the EXACT same limiting
  // behaviour (burst 30, then 1 per 500 ms sustained, capped at 30) computed
  // lazily from elapsed time on each attempt. Observable behaviour is
  // identical: the cap is what matters externally, and idle sockets now cost
  // ZERO timers/wake-ups instead of one interval handle + 2 wake-ups/s each —
  // meaningful at influencer-campaign concurrency (1000 sockets = 2000 timer
  // events/s eliminated).
  let joinBudget = JOIN_BURST;
  let lastRefillAt = Date.now();
  socket.data.joinBudget = () => {
    const now = Date.now();
    const refills = Math.floor((now - lastRefillAt) / JOIN_REFILL_MS);
    if (refills > 0) {
      joinBudget = Math.min(JOIN_BURST, joinBudget + refills);
      lastRefillAt += refills * JOIN_REFILL_MS;
    }
    if (joinBudget <= 0) return false;
    joinBudget -= 1;
    return true;
  };

  // client subscribes to its conversation + user rooms — membership is
  // AUTHORIZED BY THE APP; only allowed rooms are actually joined.
  socket.on("join", async (data: { rooms?: string[]; room?: string }) => {
    try {
      if (!socket.data.joinBudget?.()) return; // throttled — silently ignored
      const rooms = (data.rooms ?? (data.room ? [data.room] : [])).filter(allowedRoom).slice(0, 100);
      if (rooms.length === 0) return;
      M.joins++;
      const { allowed } = await authorizeRooms(token, rooms);
      for (const r of allowed) {
        socket.join(r);
      }
      if (allowed.length < rooms.length) {
        M.joinDenied += rooms.length - allowed.length;
        console.log(`[chat-hub] join denied ${rooms.length - allowed.length} room(s) for socket ${socket.id}`);
      }
    } catch {
      /* authorization failures deny by construction */
    }
  });

  socket.on("leave", (data: { room: string }) => {
    if (allowedRoom(data?.room)) socket.leave(data.room);
  });

  socket.on("error", (err) => {
    console.error("[chat-hub] socket error:", err?.message ?? err);
  });

  socket.on("disconnect", () => {
    // PHASE 2 / D2: nothing to clean up — the lazy token bucket owns no timer.
    M.disconnects++;
    M.connectedNow = Math.max(0, M.connectedNow - 1);
  });
});

// Port conflicts must kill THIS process, not linger half-alive.
httpServer.on("error", (err: NodeJS.ErrnoException) => {
  console.error(`[chat-hub] FATAL public listener :${PORT} — ${err.code ?? err.message}. Exiting so the supervisor restarts a clean instance.`);
  process.exit(1);
});

// internal relay on a SEPARATE port — socket.io owns the public listener's
// request handler, so the Next API calls this relay instead of the main server.
// PART 3: the relay also serves GET /metrics (token-gated, see HubMetrics).
const relay = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/metrics") {
    if (!METRICS_TOKEN) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "METRICS_UNCONFIGURED", message: "METRICS_TOKEN is not set (fail-closed)" } }));
      return;
    }
    const presented = req.headers["x-metrics-token"];
    const presentedStr = typeof presented === "string" ? presented : Array.isArray(presented) ? String(presented[0]) : "";
    if (!presentedStr || !secretMatches(presentedStr, METRICS_TOKEN)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Invalid or missing X-Metrics-Token" } }));
      return;
    }
    try {
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ data: hubMetricsSnapshot() }));
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "METRICS_RENDER_FAILED", message: String(e).slice(0, 120) } }));
    }
    return;
  }
  if (req.method === "POST" && req.url === "/broadcast") {
    // F-06: the relay is authenticated with the shared secret (fail closed in
    // production without CHAT_RELAY_SECRET; dev uses the documented fallback).
    const secret = relaySecret();
    const presented = req.headers["x-chat-relay-secret"];
    const presentedStr = typeof presented === "string" ? presented : Array.isArray(presented) ? String(presented[0]) : "";
    if (!secret || !presentedStr || !secretMatches(presentedStr, secret)) {
      M.relayRejects++;
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized relay" }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) req.destroy(); // abuse guard
    });
    req.on("end", () => {
      try {
        const body = JSON.parse(raw) as { room?: string; rooms?: string[]; event: string; payload: unknown };
        const rooms = (body.rooms ?? (body.room ? [body.room] : [])).filter(allowedRoom);
        if (rooms.length === 0 || typeof body.event !== "string") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "bad room/event" }));
          return;
        }
        for (const r of rooms) io.to(r).emit(body.event, body.payload);
        M.broadcasts++;
        M.broadcastTargets += rooms.length;
        console.log("[chat-hub] broadcast to", rooms.join(","), body.event);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "bad json" }));
      }
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ ok: false, error: "not found" }));
});
relay.on("error", (err: NodeJS.ErrnoException) => {
  console.error(`[chat-hub] FATAL relay listener :${RELAY_PORT} — ${err.code ?? err.message}. Exiting so the supervisor restarts a clean instance.`);
  process.exit(1);
});
// Loopback-only bind: the Caddyfile already declares :3103 internal-only, and
// the Next API is same-host (127.0.0.1). Binding loopback closes external
// reachability on the webhost even if its firewall is open — the relay
// SECRET stays the auth boundary; this is defense in depth.
relay.listen(RELAY_PORT, "127.0.0.1", () => {
  console.log(`[chat-hub] internal broadcast relay on port ${RELAY_PORT} (secret required)`);
});

httpServer.listen(PORT, () => {
  console.log(`[chat-hub] socket.io broadcast hub on port ${PORT} (authenticated)`);
});

process.on("SIGTERM", () => {
  httpServer.close(() => process.exit(0));
});
process.on("SIGINT", () => {
  httpServer.close(() => process.exit(0));
});
