import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { cancelDeletion } from "@/lib/media/lifecycle";
import { readJsonBody, bodyStr } from "@/lib/media/reauth";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/deletion/cancel — grace-period escape.
// ----------------------------------------------------------------------------
// Body: { assetId, reason? }. Returns a pending_deletion asset to active and
// cancels its open ledger row (channel gc or manual alike). Audited.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-deletion-cancel", 20);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const assetId = bodyStr(body, "assetId", "assetId");
  const reason = typeof body.reason === "string" ? (body.reason as string).slice(0, 200) : "";

  const result = await cancelDeletion({ assetId, adminId: admin.id, reason });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.deletion_cancel",
    entityType: "media_asset",
    entityId: assetId,
    after: { ...result, reason },
  });

  return ok(result);
});
