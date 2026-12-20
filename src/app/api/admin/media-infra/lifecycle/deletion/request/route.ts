import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { requestDeletion } from "@/lib/media/lifecycle";
import { readJsonBody, bodyStr } from "@/lib/media/reauth";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/deletion/request — PHASE 2B step 1.
// ----------------------------------------------------------------------------
// Body: { assetId, reason }.
//
// Runs the FULL eligibility gate server-side (fresh targeted reference scan
// over every scanned field group, scan-coverage status, verified-reference
// count, object existence) and only then moves the asset to pending_deletion
// with a server-enforced grace window (media.deletion.grace_hours, default
// 72h) and a permanent MediaAssetDeletion ledger row. NOT_ELIGIBLE responses
// carry the full reason list — the client never decides eligibility.
//
// RBAC: media.infra (MFA-gated). Rate-limited (20/min). Audited: action
// "media.lifecycle.deletion_request".
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-deletion-request", 20);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const assetId = bodyStr(body, "assetId", "assetId");
  const reason = bodyStr(body, "reason", "A deletion reason");

  const result = await requestDeletion({ assetId, reason, adminId: admin.id });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.deletion_request",
    entityType: "media_asset",
    entityId: assetId,
    after: {
      assetId: result.assetId,
      graceUntil: result.graceUntil,
      ledgerId: result.ledgerId,
      eligibility: result.eligibility.checks,
    },
  });

  return ok({
    assetId: result.assetId,
    graceUntil: result.graceUntil,
    ledgerId: result.ledgerId,
    eligibility: result.eligibility,
  });
});
