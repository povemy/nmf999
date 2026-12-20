import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { setQuarantine } from "@/lib/media/lifecycle";
import { readJsonBody, bodyStr } from "@/lib/media/reauth";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/quarantine — review hold toggle.
// ----------------------------------------------------------------------------
// Body: { assetId, on: boolean }. Quarantine blocks deletion requests (the
// admin must unquarantine deliberately) and signals "under review" in the
// registry. Objects are never touched. Audited.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-quarantine", 20);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const assetId = bodyStr(body, "assetId", "assetId");
  if (typeof body.on !== "boolean") throw new ApiError(400, "VALIDATION", "on must be a boolean");

  const result = await setQuarantine({ assetId, on: body.on, adminId: admin.id });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.quarantine",
    entityType: "media_asset",
    entityId: assetId,
    after: result,
  });

  return ok(result);
});
