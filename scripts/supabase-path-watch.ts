/**
 * /home/z/my-project/scripts/supabase-path-watch.ts — network-path watcher
 * (2026-12-22 incident: sandbox egress → Supabase pooler blackhole).
 *
 * Evidence at incident time (all from inside the sandbox):
 *   • Fresh pg connection to the pooler: connect timeout (8s+).
 *   • TCP SYN to aws-0-ap-southeast-1.pooler.supabase.com:5432/6543/443
 *     — dropped for ALL 3 A-records; same for aws-1 cluster and ALL other
 *     regions' poolers (us-east-1, eu-central-1, us-west-1).
 *   • Egress is otherwise healthy: github:22/443, s3.amazonaws.com:443,
 *     Cloudflare-fronted hosts (incl. the project's own REST API — HTTP 401
 *     in 278ms → the Supabase PROJECT IS UP), dns.google, check-host.net.
 *   • External vantage (check-host.net, NL/SE/SI nodes) connects to the
 *     same pooler in ~180ms → the pooler is up for everyone else.
 *   • Supabase status page: all systems operational.
 *   • Sandbox egress IP: 47.57.232.232 (Alibaba HK); single NIC, single
 *     default route — no alternate source address available.
 *   • Direct db.<ref>.supabase.co resolves IPv6-only; the sandbox has no
 *     global IPv6 → ECONNREFUSED locally. No IPv4 direct path (no add-on).
 *
 * Conclusion: the break is on the path FROM this egress IP TO the pooler's
 * AWS ELB IPs (packet drop), starting with the 2026-12-22 11:11 UTC sandbox
 * reboot. Nothing app-side or Supabase-project-side can fix it; it heals
 * either with time (transient routing) or with a different egress IP
 * (platform restart of the sandbox instance).
 *
 * WHAT THIS WATCHER DOES: every 120 s, one gentle probe (single TCP SYN,
 * 6s cap; on TCP success one pg connect + a 1-row query to confirm the full
 * path). Timestamped one-line results appended to
 * /tmp/supabase-path-watch.log; on first full recovery it writes a
 * RECOVERED marker line and exits (one-shot — recovery is permanent news,
 * not a heartbeat). The app needs no restart to use the healed path: the
 * Prisma pools reconnect on their next acquire.
 */
import { appendFileSync } from "node:fs";
import net from "node:net";

const LOG = "/tmp/supabase-path-watch.log";
const POOLER_HOST = "aws-0-ap-southeast-1.pooler.supabase.com";
const PROBE_EVERY_MS = 120_000;

function stamp(): string {
  return new Date().toISOString();
}

function log(msg: string): void {
  const line = `[${stamp()}] ${msg}`;
  appendFileSync(LOG, line + "\n");
  console.log(line);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function tcpProbe(): Promise<number> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.createConnection({ host: POOLER_HOST, port: 5432, timeout: 6000 });
    const done = (label: string) => { s.destroy(); resolve(label === "up" ? Date.now() - t0 : -1); return label; };
    s.once("connect", () => { done("up"); });
    s.once("timeout", () => { s.destroy(); resolve(-1); });
    s.once("error", () => resolve(-1));
  });
}

async function fullPgCheck(): Promise<boolean> {
  try {
    const { Client } = await import("pg");
    const fs = await import("node:fs");
    const env = fs.readFileSync("/home/z/my-project/.env", "utf8");
    const line = env.split("\n").find((l) => l.startsWith("SUPABASE_DATABASE_URL="));
    if (!line) return false;
    const url = line.slice("SUPABASE_DATABASE_URL=".length).trim();
    const client = new Client({ connectionString: url, connectionTimeoutMillis: 6000, statement_timeout: 6000 });
    await client.connect();
    const v = await client.query("select 1 as ok");
    await client.end();
    return v.rows[0]?.ok === 1;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  log(`watcher started — probing ${POOLER_HOST}:5432 every ${PROBE_EVERY_MS / 1000}s (gentle single-SYN + full pg check on TCP success).`);
  for (;;) {
    const rtt = await tcpProbe();
    if (rtt >= 0) {
      log(`TCP up (${rtt}ms) — running full pg check…`);
      if (await fullPgCheck()) {
        log("RECOVERED — full PostgreSQL path to Supabase is healthy again. The app reconnects on its own (Prisma re-acquires). Exiting watcher.");
        return;
      }
      log("TCP up but pg check failed — continuing to watch.");
    } else {
      log("still down — TCP SYN to pooler dropped (no reply within 6s).");
    }
    await sleep(PROBE_EVERY_MS);
  }
}

main();
