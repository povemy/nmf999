import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { cdnStatus } from "@/lib/media/cdn";
import type { MediaInfraCdnData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/cdn — PHASE 2B CDN Management status board.
// ----------------------------------------------------------------------------
// Read-only: per-provider CDN configuration status, delivery hostname, origin
// facts, cache-control policy visibility, purge capability (honest — purge is
// only "configured" when its OWN credentials exist) and the last successful
// audited CDN verification (AdminAuditLog rows written by cdn/test).
// RBAC: any admin session (read-only board); mutations elsewhere require
// media.infra + MFA. Rate limit generous (read board, 120/min like overview).
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-cdn", 120);
  await requireAdmin();
  const data = (await cdnStatus()) as MediaInfraCdnData;
  return ok(data);
});
