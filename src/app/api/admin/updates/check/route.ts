import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { checkForUpdates } from "@/lib/update-center/github";
import { syncActiveConnectionIntoConfig } from "@/lib/update-center/github-connection";
import type { UpdateCheckData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/check — GitHub comparison for the Update Center.
// READ-ONLY: fetches the mirror clone under the deployment root (never
// `git pull`, never inside the project checkout) and compares the RUNNING
// commit with origin/<branch>. Every admin role may check (task §7);
// approval/deployment is separately cap-gated. Degraded results NEVER
// report an update as available.
// GITHUB CONNECTION MANAGER (2026-12-15): the check first syncs the
// DB-managed active connection into the sync config override — the CHECKER
// and the RUNNER both resolve repository/branch/credential from the same
// activated source (feature spec §3); env/origin remains the fallback.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-check", 10);
  await requireAdmin();
  await syncActiveConnectionIntoConfig();
  const data: UpdateCheckData = checkForUpdates();
  return ok(data);
});
