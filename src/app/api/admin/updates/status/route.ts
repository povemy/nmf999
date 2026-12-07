import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readDeploymentState, toApiJobState } from "@/lib/update-center/state";
import { readJobLog } from "@/lib/update-center/deploy";
import type { UpdateJobState } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/status — live deployment job (null when idle).
// Reads the deployment-root state file (written by the detached runner,
// survives app restarts and browser refreshes). Every admin role may watch
// progress (task §7). Includes a short sanitized log tail for the compact
// terminal panel; the full log is at /api/admin/updates/logs.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-status", 240);
  await requireAdmin();
  const state = readDeploymentState();
  if (!state) return ok<UpdateJobState | null>(null);
  const log = readJobLog(state.jobId, 80);
  return ok(toApiJobState(state, log?.lines ?? []));
});
