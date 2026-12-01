// GET /api/health/live — process LIVENESS only. NO database access by design
// (user rule #3). Reports process uptime, event-loop lag, memory, open FDs —
// all read from /proc and the in-process samplers. Cheap enough to poll at 1Hz.
// G4.6 (observability): the sampling logic now lives ONCE in
// src/lib/obs/health.ts (sampleLive) and is shared with the health-watch cron
// rail — this route keeps its exact response envelope (incl. dbQueried:false).
import { sampleLive } from "@/lib/obs/health";
import type { HealthLiveData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

export async function GET() {
  const s = sampleLive();
  const data: HealthLiveData = {
    status: "live",
    uptimeSec: s.uptimeSec,
    eventLoopLagP95Ms: s.eventLoopLagP95Ms,
    rssMb: s.rssMb,
    heapUsedMb: s.heapUsedMb,
    fdCount: s.fdCount,
    dbQueried: false,
    time: new Date().toISOString(),
  };
  return Response.json(
    { data },
    { headers: { "Cache-Control": "no-store" } },
  );
}
