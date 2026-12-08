import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { probeAllServices } from "@/lib/update-center/health";
import { memorySnapshot, readDevServerHold, toApiHold } from "@/lib/update-center/dev-server";
import { pausableSnapshot, toApiServiceHolds } from "@/lib/update-center/service-holds";
import type { UpdateServicesData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/system/services — Update Center service monitor (light
// probes; every admin role incl. moderator — task §7 view permission).
// Distinct from /api/admin/system/health (the DEEP db/ledger board consumed
// by the System Health view): these probes are cheap and polled frequently.
// Also carries the dev-server hold record (why :3002 is deliberately down),
// the chat/scheduler headroom holds, a live pausable-services snapshot
// (running + measured RSS — the "Stop/Pause" actions exist because release
// builds need ~2.6 GB free and are OOM-killed without that headroom) and a
// memory snapshot.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-services", 120);
  await requireAdmin();
  const data: UpdateServicesData = await probeAllServices();
  data.devServerHold = toApiHold(readDevServerHold());
  data.serviceHolds = toApiServiceHolds();
  data.pausable = await pausableSnapshot();
  data.memory = memorySnapshot();
  return ok(data);
});
