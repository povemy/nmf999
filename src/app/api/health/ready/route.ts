// GET /api/health/ready — bounded readiness probe (user rule #3).
// ONE lightweight query (SELECT 1) raced against a 1.2s timeout. Never runs
// the full-ledger invariants — those stay in /api/health for ops/diagnostics
// and are excluded from routine load-test polling.
// G4.6 (observability): the probe itself now lives ONCE in
// src/lib/obs/health.ts (checkReady) and is shared with the health-watch cron
// rail — this route keeps its exact response envelope and 503 NOT_READY
// behavior (incl. the production refId sanitization).
import { checkReady } from "@/lib/obs/health";
import type { HealthReadyData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

export async function GET() {
  const r = await checkReady();
  if (r.ok) {
    const data: HealthReadyData = { status: "ready", db: "up", dbProbeMs: r.ms, time: new Date().toISOString() };
    return Response.json(
      { data },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  // Phase 2.3 (P2.3-6): production sanitization — a DB probe failure can
  // carry Prisma connection internals (server host/port, credentials shape);
  // clients get the generic reason + a short ref id, the details stay in the
  // server log. Dev keeps the full message for debugging.
  const isProd = process.env.NODE_ENV === "production";
  let refId = "";
  if (isProd) {
    refId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    console.error(`[health/ready] ref=${refId} probe failed: ${r.detail ?? "unknown"}`);
  }
  return Response.json(
    {
      error: {
        code: "NOT_READY",
        message: isProd ? "readiness probe failed" : r.detail ?? "readiness probe failed",
        dbProbeMs: r.ms,
        ...(isProd ? { meta: { refId } } : {}),
      },
    },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}
