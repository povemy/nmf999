import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { activeStorageDriver, activeModeDetail, r2EnvSnapshot } from "@/lib/media/config";
import { measureUploads } from "@/lib/media/stats";
import { registryStats } from "@/lib/media/registry";
import type { MediaInfraOverviewData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/overview — Phase 0 honest status board.
// ----------------------------------------------------------------------------
// Read-only (requireAdmin — every admin role may watch; nothing here mutates
// provider state). Returns ONLY verifiable facts: the resolved storage mode,
// measured managed-uploads usage (cached 60 s — see lib/media/stats.ts), the
// CDN/redirect posture, the truthful "not implemented" processing matrix, and
// observable media activity (AdminAuditLog campaign uploads + ImportJob
// image-copy runs). No invented metrics; missing data is reported as absent.
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-overview", 120);
  await requireAdmin();

  const url = new URL(req.url);
  const refresh = url.searchParams.get("refresh") === "1";
  const measured = await measureUploads({ refresh });
  const r2 = r2EnvSnapshot();
  const driver = activeStorageDriver();

  // PHASE 1 — registry aggregates (DB counts/aggregates only — no disk
  // walk, no reference scan here; those are the explicit backfill/reconcile
  // operations). Registered bytes are the MANAGED-storage measurement;
  // the uploads-dir and VPS-disk metrics above remain the separate numbers
  // they always were.
  const stats = await registryStats();

  // Observable media activity — lazy server-only Prisma import.
  const { db } = await import("@/lib/db");
  const [uploadRows, uploadTotal, importRows] = await Promise.all([
    db.adminAuditLog.findMany({
      where: { action: "campaign.media_upload" },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { adminEmail: true, entityId: true, createdAt: true, afterJson: true },
    }),
    db.adminAuditLog.count({ where: { action: "campaign.media_upload" } }),
    db.importJob.findMany({
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { id: true, status: true, phaseDetail: true, progressJson: true, createdAt: true, finishedAt: true },
    }),
  ]);

  const uploads = uploadRows.map((row) => {
    let bytes: number | null = null;
    let mime: string | null = null;
    let urlStored: string | null = null;
    try {
      const parsed = JSON.parse(row.afterJson ?? "{}") as { bytes?: number; mime?: string; url?: string };
      bytes = typeof parsed.bytes === "number" ? parsed.bytes : null;
      mime = typeof parsed.mime === "string" ? parsed.mime : null;
      urlStored = typeof parsed.url === "string" ? parsed.url : null;
    } catch {
      /* malformed legacy rows render as metadata-less entries */
    }
    return {
      at: row.createdAt.toISOString(),
      adminEmail: row.adminEmail,
      name: row.entityId,
      bytes,
      mime,
      url: urlStored,
    };
  });

  const imports = importRows.map((job) => {
    let imagesCopied: number | null = null;
    try {
      const progress = JSON.parse(job.progressJson ?? "{}") as { imagesCopied?: number };
      imagesCopied = typeof progress.imagesCopied === "number" ? progress.imagesCopied : null;
    } catch {
      /* no imagesCopied in this job's progress */
    }
    return {
      id: job.id,
      status: job.status,
      phaseDetail: job.phaseDetail,
      imagesCopied,
      createdAt: job.createdAt.toISOString(),
      finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
    };
  });

  const lastUploadAt = uploads.length > 0 ? uploads[0].at : null;
  const lastImportAt = imports.length > 0 ? imports[0].createdAt : null;
  const candidates = [lastUploadAt, lastImportAt].filter((x): x is string => x !== null);
  const lastStorageActivityAt = candidates.length > 0 ? candidates.sort().at(-1) ?? null : null;

  const payload: MediaInfraOverviewData = {
    storage: {
      mode: driver,
      modeDetail: activeModeDetail(),
      uploads: {
        root: measured.root,
        accessible: measured.accessible,
        accessError: measured.accessError,
        files: measured.files,
        bytes: measured.bytes,
        truncated: measured.truncated,
        walkError: measured.walkError,
        statErrors: measured.statErrors,
        measuredAt: measured.measuredAt,
      },
      disk: measured.disk
        ? {
            totalBytes: measured.disk.totalBytes,
            freeBytes: measured.disk.freeBytes,
            availableBytes: measured.disk.availableBytes,
            usedBytes: measured.disk.usedBytes,
            note: measured.diskNote,
          }
        : { totalBytes: null, freeBytes: null, availableBytes: null, usedBytes: null, note: measured.diskNote ?? "Filesystem capacity unavailable in this environment" },
    },
    registry: {
      totalAssets: stats.totalAssets,
      totalRegisteredBytes: stats.totalRegisteredBytes,
      referencedAssets: stats.referencedAssets,
      unreferencedScanned: stats.unreferencedScanned,
      unknownScanStatus: stats.unknownScanStatus,
      missingAssets: stats.missingAssets,
      lastBackfillAt: stats.lastBackfillAt,
      lastReconcileAt: stats.lastReconcileAt,
    },
    cdn: {
      active: driver === "r2",
      deliveryOrigin: driver === "r2" && r2.publicBaseUrl ? r2.publicBaseUrl : "same-origin (/uploads/** static)",
      redirectLayer: { implemented: true, active: driver === "r2", target: r2.publicBaseUrl },
      browserCaching: "public, max-age=31536000, immutable on /uploads/**",
    },
    processing: {
      image: "not_implemented",
      video: "not_implemented",
      audio: "not_implemented",
      backgroundJobs: "not_implemented",
      queue: "not_configured",
    },
    activity: {
      uploads: { total: uploadTotal, recent: uploads },
      imports: { recent: imports },
      lastStorageActivityAt,
    },
  };

  return ok(payload);
});
