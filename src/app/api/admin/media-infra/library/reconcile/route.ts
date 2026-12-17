import { NextRequest } from "next/server";
import { handle, ok, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { runReconciliation } from "@/lib/media/reconciliation";
import type { MediaLibraryReconcileData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/library/reconcile — Phase 1 reference
// reconciliation.
// ----------------------------------------------------------------------------
// Scans every SUPPORTED media-bearing business field, matches values to
// registered assets via canonical storage keys (trusted DB values + known
// provider URL patterns ONLY — nothing is fetched), records/refreshes
// verified references, flips vanished URLs' reference rows to "stale"
// (append-only history), and stamps every asset's scan coverage.
//
// Non-destructive by construction: business rows are READ ONLY; reference
// rows are append-only; nothing is deleted anywhere; no remote requests.
//
// RBAC: media.infra (superadmin/ops — MFA REQUIRED via MFA_REQUIRED_CAPS).
// Rate-limited (6/10 min — a full-business-field scan is deliberate).
// Audited with the outcome summary.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-library-reconcile", 6, 600_000);
  const admin = await requireCap("media.infra");

  const result = await runReconciliation();

  const auditSummary = {
    assetsInRegistry: result.assetsInRegistry,
    scannedValues: result.scannedValues,
    matchedValues: result.matchedValues,
    newReferences: result.newReferences,
    refreshedReferences: result.refreshedReferences,
    restoredReferences: result.restoredReferences,
    staleMarked: result.staleMarked,
    unmatched: result.unmatched,
    referencedAssets: result.referencedAssets,
    unreferencedScanned: result.unreferencedScanned,
    unknownScanStatus: result.unknownScanStatus,
    durationMs: result.durationMs,
  };

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.reconcile",
    entityType: "media_registry",
    entityId: null,
    after: auditSummary,
  });

  const payload: MediaLibraryReconcileData = { ...result };
  return ok(payload);
});
