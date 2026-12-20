import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { runOrphanScan } from "@/lib/media/orphan";
import type { MediaInfraOrphanData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/lifecycle/orphan — PHASE 2B orphan dry-run scan.
// ----------------------------------------------------------------------------
// READ-ONLY report (spec §6): verified / potential orphans, missing objects,
// unknown-reference-status, pending registration, unregistered physical
// objects (bounded active-provider inventory), affected bytes. NOTHING is
// deleted, NOTHING is reclassified — the report is a snapshot.
//
// RBAC: media.infra (MFA-gated — the scan performs provider object probes).
// Rate-limited hard (4 / 10 min — the scan can be expensive). Audited with
// the classification counts.
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-orphan-scan", 4, 600_000);
  const admin = await requireCap("media.infra");

  let verifyObjects = true;
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === "object" && (parsed as { verifyObjects?: unknown }).verifyObjects === false) {
      verifyObjects = false;
    }
  } catch {
    /* empty body → default (full scan with object checks) */
  }

  const report = (await runOrphanScan({ verifyObjects })) as MediaInfraOrphanData;

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.lifecycle.orphan_scan",
    entityType: "media_registry",
    entityId: null,
    after: {
      ranAt: report.ranAt,
      durationMs: report.durationMs,
      filesInspected: report.filesInspected,
      registeredObjects: report.registeredObjects,
      unregisteredObjects: report.unregisteredObjects,
      referencedObjects: report.referencedObjects,
      verifiedOrphans: report.verifiedOrphans,
      potentialOrphans: report.potentialOrphans,
      missingObjects: report.missingObjects,
      unknownReferenceStatus: report.unknownReferenceStatus,
      pendingRegistration: report.pendingRegistration,
      affectedBytes: report.affectedBytes,
      objectChecks: report.objectChecks,
      verifyObjects,
    },
  });

  return ok(report);
});
