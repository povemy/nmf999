import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { runBackfill } from "@/lib/media/reconciliation";
import type { MediaLibraryBackfillBody, MediaLibraryBackfillData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/library/backfill — Phase 1 legacy media backfill.
// ----------------------------------------------------------------------------
// Discovers files in the MANAGED uploads root and registers them in the
// Central Media Registry (source "legacy_backfill"). dryRun=true (default in
// doubt) inventories with ZERO writes; dryRun=false applies idempotently and
// verifies presence (missing↔active flips are status-only).
//
// Non-destructive by construction: no file is moved, renamed, overwritten or
// deleted; no business row is touched; re-runs never duplicate assets.
//
// RBAC: media.infra (superadmin/ops — MFA REQUIRED via MFA_REQUIRED_CAPS,
// enforced inside requireCap→requireAdmin). Rate-limited hard (6/10 min) —
// a full-managed-directory walk+hash is an expensive, deliberate operation.
// Audited: the outcome summary (counts only, never file listings) lands in
// AdminAuditLog.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-library-backfill", 6, 600_000);
  const admin = await requireCap("media.infra");

  let body: MediaLibraryBackfillBody = {};
  try {
    const parsed = (await req.json()) as MediaLibraryBackfillBody;
    if (parsed && typeof parsed === "object") body = parsed;
  } catch {
    /* empty body → defaults */
  }
  if (body.dryRun != null && typeof body.dryRun !== "boolean") {
    throw new ApiError(400, "VALIDATION", "dryRun must be a boolean");
  }
  const dryRun = body.dryRun !== false; // omitted → the SAFE dry run

  const result = await runBackfill({ dryRun });

  // Audit summary — counts + notes only (the files array can be large; the
  // UI receives the full bounded result but the audit log stays compact).
  const auditSummary = {
    dryRun: result.dryRun,
    scannedFiles: result.scannedFiles,
    eligible: result.eligible,
    registered: result.registered,
    duplicates: result.duplicates,
    wouldRegister: result.wouldRegister,
    skipped: result.skipped,
    missingMarked: result.missingMarked,
    missingRestored: result.missingRestored,
    truncated: result.truncated,
    durationMs: result.durationMs,
  };

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: dryRun ? "media.backfill.dry_run" : "media.backfill.apply",
    entityType: "media_registry",
    entityId: null,
    after: auditSummary,
  });

  const payload: MediaLibraryBackfillData = { ...result };
  return ok(payload);
});
