import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { confirmDeletion } from "@/lib/media/lifecycle";
import { requirePrivilegedReAuth, readJsonBody, bodyStr } from "@/lib/media/reauth";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/deletion/confirm — PHASE 2B step 2
// (the PRIVILEGED execution).
// ----------------------------------------------------------------------------
// Body: { assetId, confirm: "DELETE", password, code }.
//
// The route enforces, server-side, in order:
//   1. media.infra capability + MFA enrollment (requireCap),
//   2. typed confirmation ("DELETE" — checked FIRST so a wrong token never
//      burns a valid TOTP step),
//   3. current-password re-verification (uniform failure — no oracle),
//   4. a LIVE TOTP code whose time-step is burned immediately (replay-proof),
//   then the lifecycle engine enforces the operational gates: grace window
//   elapsed → fresh full reference verification (zero refs or BLOCKED) →
//   object exists → provider delete → object verified gone → permanent
//   tombstone + ledger completion.
//
// Every outcome (completed / failed / blocked) is audited with the step
// trail; failures NEVER silently retry.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-deletion-confirm", 10, 600_000);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const assetId = bodyStr(body, "assetId", "assetId");
  await requirePrivilegedReAuth(admin, body, "DELETE");

  const result = await confirmDeletion({ assetId, adminId: admin.id });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.deletion_confirm",
    entityType: "media_asset",
    entityId: assetId,
    after: { outcome: result.outcome, detail: result.detail, steps: result.steps },
  });

  if (result.outcome !== "completed") {
    throw new ApiError(409, `DELETION_${result.outcome.toUpperCase()}`, result.detail, { steps: result.steps });
  }
  return ok(result);
});
