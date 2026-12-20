import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { activeStorageDriver, activeModeDetail, r2EnvSnapshot, bunnyEnvSnapshot } from "@/lib/media/config";
import { measureUploads } from "@/lib/media/stats";
import { registryStats } from "@/lib/media/registry";
import { lastProviderTestResults } from "@/lib/media/provider-test";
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
//
// PHASE 2A (2026-12-20) adds the Bunny.net status board: config presence,
// active-driver truth, the most recent audited connection test, and
// REGISTRY-KNOWN Bunny assets/bytes (aggregated from MediaAsset rows — never
// an account-level usage number, which this app has no Bunny API access to).
// The Storage Zone password is never read here beyond its boolean presence in
// bunnyEnvSnapshot; every value surfaced (zone name, region, Pull Zone
// hostname) is a non-secret public origin fact.
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-overview", 120);
  await requireAdmin();

  const url = new URL(req.url);
  const refresh = url.searchParams.get("refresh") === "1";
  const measured = await measureUploads({ refresh });
  const r2 = r2EnvSnapshot();
  const bunny = bunnyEnvSnapshot();
  const driver = activeStorageDriver();

  // PHASE 1 — registry aggregates (DB counts/aggregates only — no disk
  // walk, no reference scan here; those are the explicit backfill/reconcile
  // operations). Registered bytes are the MANAGED-storage measurement;
  // the uploads-dir and VPS-disk metrics above remain the separate numbers
  // they always were.
  const stats = await registryStats();

  // PHASE 2A — the honest "last connection-test" fact for the Bunny board
  // (null = never tested). One audit-log read; zero new persistence.
  const lastTests = await lastProviderTestResults(["bunny"]);

  // Registry-known Bunny assets/bytes — a groupBy over MediaAsset rows, NOT
  // an account-level usage claim (no Bunny account API is integrated).
  const bunnyRegistry = stats.byProvider.find((g) => g.provider === "bunny") ?? null;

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

  // CDN posture, driver-aware since PHASE 2A: r2 serves through its custom
  // domain, bunny through its Pull Zone, local stays same-origin. The legacy
  // /uploads/** redirect layer (src/proxy.ts G4) now maps onto EITHER CDN
  // provider's base URL with the identical uploads/ key convention.
  const cdnActive = driver === "r2" || driver === "bunny";
  const cdnTarget = driver === "bunny" ? bunny.cdnBaseUrl : r2.publicBaseUrl;
  const deliveryOrigin = cdnActive && cdnTarget ? cdnTarget : "same-origin (/uploads/** static)";
  const browserCaching =
    driver === "bunny"
      ? "Immutable-named objects; edge + browser caching governed by the Pull Zone configuration"
      : "public, max-age=31536000, immutable on /uploads/**";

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
    bunny: {
      configured: bunny.configured,
      active: driver === "bunny",
      storageZone: bunny.storageZone,
      region: bunny.region,
      cdnBaseUrl: bunny.cdnBaseUrl,
      lastTest: lastTests.bunny ?? null,
      registry: {
        assets: bunnyRegistry ? bunnyRegistry.count : 0,
        bytes: bunnyRegistry ? bunnyRegistry.bytes : null,
      },
    },
    cdn: {
      active: cdnActive,
      deliveryOrigin,
      redirectLayer: { implemented: true, active: cdnActive, target: cdnTarget },
      browserCaching,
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
