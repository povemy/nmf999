import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { enqueueVerifiedOrphansForDeletion } from "@/lib/media/orphan";
import { requirePrivilegedReAuth, readJsonBody, bodyStr } from "@/lib/media/reauth";
import type { MediaInfraGcData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/gc — PHASE 2B GC enqueue (explicit).
// ----------------------------------------------------------------------------
// Body: { reason, confirm: "GC", password, code, cap? }.
//
// NOT automatic collection: this ENQUEUES verified orphans (past the
// configured unreferenced-age threshold, re-verified fresh) into the SAME
// pending_deletion + grace + privileged-confirmation pipeline as manual
// deletions. NOTHING is deleted by this call. Refused while the Setting
// media.gc.enabled is false (the operator's deliberate switch — default
// OFF). There is no background deletion anywhere in the platform.
//
// PRIVILEGED gate identical to deletion confirm: media.infra + MFA + current
// password + LIVE burned TOTP + typed "GC" + reason. Audited per invocation
// with the enqueue/skip summary.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-gc-enqueue", 4, 600_000);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const reason = await requirePrivilegedReAuth(admin, body, "GC");
  const cap = typeof body.cap === "number" && Number.isInteger(body.cap) && body.cap > 0 ? Math.min(body.cap, 100) : 50;

  const result: MediaInfraGcData = await enqueueVerifiedOrphansForDeletion({ adminId: admin.id, reason, cap });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.gc_enqueue",
    entityType: "media_registry",
    entityId: null,
    after: {
      gcEnabled: result.gcEnabled,
      minUnreferencedHours: result.minUnreferencedHours,
      enqueuedCount: result.enqueued.length,
      skippedCount: result.skipped.length,
      cap: result.cap,
      enqueued: result.enqueued.slice(0, 25),
      skipped: result.skipped.slice(0, 25),
    },
  });

  return ok(result);
});
