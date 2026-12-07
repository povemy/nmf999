import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readHistory } from "@/lib/update-center/state";
import { updateCenterConfig } from "@/lib/update-center/config";
import type { UpdateHistoryData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/history — terminal deployments (newest first,
// bounded at 50 entries by the state module). Tamper-resistant audit trail
// ALSO lives in the ActivityLog (admin.update.* actions). Every admin role.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-history", 60);
  await requireAdmin();
  const cfg = updateCenterConfig();
  const data: UpdateHistoryData = { entries: readHistory(), releaseRetention: cfg.releaseRetention };
  return ok(data);
});
