import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { lifecycleBoard } from "@/lib/media/lifecycle";
import type { MediaInfraLifecycleData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/lifecycle — PHASE 2B lifecycle status board.
// ----------------------------------------------------------------------------
// Read-only: status counts (active/pending_deletion/quarantined/deleted/
// missing/orphaned/…), the pending-deletion queue with grace countdowns, the
// recent deletion ledger (MediaAssetDeletion rows) and the configured
// grace/freshness settings.
// RBAC: any admin session (read-only board). Rate limit like overview (120/min).
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-lifecycle", 120);
  await requireAdmin();
  const data = (await lifecycleBoard()) as MediaInfraLifecycleData;
  return ok(data);
});
