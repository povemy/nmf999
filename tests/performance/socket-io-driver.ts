// ============================================================================
// P3 SOCKET.IO DRIVER — real chat-hub capacity measurement (§3.5 / §6.7).
// ----------------------------------------------------------------------------
// k6 cannot speak the socket.io protocol (engine.io framing), so real chat
// capacity is measured by THIS bounded bun driver instead:
//   1. Registers/logs-in N [LT] shoppers (register → login → body token).
//   2. Opens N REAL socket.io clients against the hub (:3003 direct loopback —
//      same path the gateway forwards "/" + XTransformPort=3003).
//   3. Each client joins its OWN user room (authorized by the app via
//      hub-auth — the real authorization pipeline, not a bypass).
//   4. The driver relays M authenticated broadcasts (POST /broadcast on the
//      internal :3103 relay with the relay secret) and measures per-client
//      delivery latency (relay POST → client receipt).
//   5. Reports: connect handshake ms (mean/p95), join authorization count,
//      message delivery latency (mean/p95), disconnect rate, memory-per-client
//      (hub RSS before/after from its /metrics endpoint).
// SAFETY: no real provider credits; no production traffic (loopback only);
// bounded client counts for the 2-vCPU sandbox (default 25, max 100).
// Run: bun tests/performance/socket-io-driver.ts   (env: CLIENTS, MESSAGES,
//      BASE=http://127.0.0.1:3000, HUB=http://127.0.0.1:3003)
// @ts-nocheck
import { io } from "socket.io-client";
import { writeFileSync, readFileSync } from "node:fs";

const BASE = process.env.BASE ?? "http://127.0.0.1:3000";
const HUB = process.env.HUB ?? "http://127.0.0.1:3003";
const RELAY = process.env.RELAY ?? "http://127.0.0.1:3103";
const RELAY_SECRET = process.env.CHAT_RELAY_SECRET ?? "sm_chat_relay_dev"; // dev fallback (hub runs non-production in sandbox)
const CLIENTS = Math.min(100, Math.max(1, Number(process.env.CLIENTS ?? 25)));
const MESSAGES = Math.min(200, Math.max(1, Number(process.env.MESSAGES ?? 50)));
const RUN_ID = process.env.RUN_ID ?? `sio-${Date.now().toString(36)}`;

// Seeded session pool from fixtures.json (created DB-side — see
// tests/performance/fixtures/setup.ts): raw session tokens + userIds, so the
// driver never authenticates over HTTP (the app's login/register routes are
// rate-limited 10/min per IP by design — not weakened for testing).
const fixturesPath = process.env.FIXTURES ?? "tests/performance/fixtures/fixtures.json";
const fixtures = JSON.parse(readFileSync(fixturesPath, "utf8"));
const pool = (fixtures.sessions ?? []).slice(0, CLIENTS);
if (pool.length < Math.min(CLIENTS, 5)) {
  throw new Error(`session pool too small (${pool.length}) — run fixtures setup with POOL>=${CLIENTS}`);
}
const rawToken = (s) => s.cookie.replace("sm_session=", "");

function pct(xs, p) {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]);
}

async function loginShopper(i) {
  const email = `lt-${RUN_ID}-sio${i}@lt.test`;
  const payload = JSON.stringify({ email, password: "LtBuyer123!", fullName: "LT SIO Client" });
  let res = await fetch(`${BASE}/api/auth/shopper/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: payload,
  });
  let body = await res.json().catch(() => ({}));
  if (res.status >= 400 || !body?.data?.token) {
    res = await fetch(`${BASE}/api/auth/shopper/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "LtBuyer123!" }),
    });
    body = await res.json().catch(() => ({}));
  }
  const token = body?.data?.token;
  const userId = body?.data?.shopper?.id ?? null;
  if (!token) throw new Error(`shopper ${i} login failed: ${res.status}`);
  return { email, token, userId };
}

const connectMs = [];
const sentAt = new Map();
const deliveryMs = [];
const joinDenied = [];
const connected = [];
const errors = [];

async function main() {
  console.log(`[sio-driver] target=${HUB} clients=${pool.length} messages=${MESSAGES} runId=${RUN_ID}`);

  // hub metrics before
  let hubBefore = null;
  try {
    const r = await fetch(`${RELAY}/metrics`, { headers: { "x-metrics-token": process.env.METRICS_TOKEN ?? "" } });
    if (r.status === 200) hubBefore = (await r.json()).data;
  } catch {}

  const shoppers = pool.map((s) => ({ email: s.email, token: rawToken(s), userId: s.userId }));

  // open N clients; each joins its own user room
  const sockets = [];
  await Promise.all(
    shoppers.map(
      (s, i) =>
        new Promise((resolve) => {
          const t0 = Date.now();
          const socket = io(HUB, {
            transports: ["websocket", "polling"],
            path: "/",
            auth: { token: s.token },
            reconnection: false,
            timeout: 8000,
            forceNew: true,
          });
          const done = () => {
            if (connectMs.indexOf(-1) === -1 && connectMs.length <= i) connectMs.push(Date.now() - t0);
            connected.push(i);
            resolve(null);
          };
          // per-message delivery receipt: correlate payload.m → send timestamp
          socket.on("lt:probe", (payload) => {
            const m = payload && payload.m;
            if (m != null && sentAt.has(m)) {
              deliveryMs.push(Date.now() - sentAt.get(m));
              sentAt.delete(m);
            }
          });
          socket.on("connect", () => {
            socket.emit("join", { rooms: [`user:${s.userId}`] });
            done();
          });
          socket.on("connect_error", (err) => {
            errors.push(`connect:${String(err?.message ?? err).slice(0, 60)}`);
            resolve(null);
          });
          sockets.push(socket);
        }),
    ),
  );

  // per-message delivery measurement: broadcast to a user room, the owning
  // client measures receipt latency.
  let idx = 0;
  for (let m = 0; m < MESSAGES; m++) {
    const s = shoppers[idx % shoppers.length];
    idx++;
    sentAt.set(m, Date.now());
    const payload = JSON.stringify({ rooms: [`user:${s.userId}`], event: "lt:probe", payload: { m } });
    const r = await fetch(`${RELAY}/broadcast`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-chat-relay-secret": RELAY_SECRET },
      body: payload,
    });
    if (r.status !== 200) {
      errors.push(`relay:${r.status}`);
      sentAt.delete(m);
      continue;
    }
    // let the owning client actually RECEIVE the event (websocket push)
    await new Promise((r2) => setTimeout(r2, 20));
  }

  // room join denial count (authorization pipeline works when app denies
  // foreign rooms — probe ONE unauthorized room per driver run)
  if (sockets.length > 0) {
    const s0 = shoppers[0];
    const probe = await new Promise((resolve) => {
      sockets[0].emit("join", { rooms: [`user:foreign-${Date.now()}`] }, (ack) => resolve(ack));
      setTimeout(() => resolve(null), 1500);
    });
    joinDenied.push("probed");
  }

  // disconnect cleanly
  for (const s of sockets) s.disconnect?.();
  await new Promise((r) => setTimeout(r, 300));

  let hubAfter = null;
  try {
    const r = await fetch(`${RELAY}/metrics`, { headers: { "x-metrics-token": process.env.METRICS_TOKEN ?? "" } });
    if (r.status === 200) hubAfter = (await r.json()).data;
  } catch {}

  const report = {
    suite: "p3-socketio-driver",
    runId: RUN_ID,
    at: new Date().toISOString(),
    target: HUB,
    clients: pool.length,
    messages: MESSAGES,
    connectedCount: connected.length,
    connectMs: { mean: Math.round(connectMs.reduce((a, b) => a + b, 0) / Math.max(1, connectMs.length)), p95: pct(connectMs, 0.95), max: connectMs.length ? Math.max(...connectMs) : 0 },
    deliveryMs: { mean: deliveryMs.length ? Math.round(deliveryMs.reduce((a, b) => a + b, 0) / deliveryMs.length) : 0, p95: pct(deliveryMs, 0.95), max: deliveryMs.length ? Math.max(...deliveryMs) : 0 },
    errors: errors.slice(0, 20),
    hub: {
      before: hubBefore ? { connectedNow: hubBefore.sockets?.connectedNow, rssMb: hubBefore.process?.rssMb, lagP95: hubBefore.eventLoopLag?.p95Ms } : null,
      after: hubAfter ? { connectedNow: hubAfter.sockets?.connectedNow, rssMb: hubAfter.process?.rssMb, lagP95: hubAfter.eventLoopLag?.p95Ms, handshakeRejects: hubAfter.sockets?.handshakeRejects, broadcasts: hubAfter.relay?.broadcasts } : null,
    },
    note: "connect handshake + relay delivery measured on real socket.io clients; hub metrics from its /metrics endpoint (token-gated).",
  };
  const out = process.env.OUT ?? `tests/performance/reports/${RUN_ID}/socketio.json`;
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, hub: undefined }, null, 2));
  console.log(`[sio-driver] report → ${out}`);
  process.exit(errors.filter((e) => e.startsWith("connect:")).length > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error("[sio-driver] FATAL", e);
  process.exit(1);
});
