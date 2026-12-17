import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { activeStorageDriver, r2EnvSnapshot } from "@/lib/media/config";
import { measureUploads } from "@/lib/media/stats";
import type { MediaInfraProvidersData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/providers — Phase 0 provider visibility.
// ----------------------------------------------------------------------------
// Read-only (requireAdmin). Local Filesystem + Cloudflare R2 + Bunny.net
// (displayed as NOT INTEGRATED — no credentials requested, no driver exists;
// Phase 0 boundary). Credential presence is boolean-only; the single value
// surfaced is R2_PUBLIC_BASE_URL (a non-secret public CDN origin).
// ?refresh=1 re-measures the uploads directory (cache bypass, manual action).
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-infra-providers", 120);
  await requireAdmin();

  const url = new URL(req.url);
  const refresh = url.searchParams.get("refresh") === "1";
  const measured = await measureUploads({ refresh });
  const r2 = r2EnvSnapshot();
  const driver = activeStorageDriver();

  const payload: MediaInfraProvidersData = {
    activeDriver: driver,
    providers: [
      {
        id: "local",
        name: "Local Filesystem",
        status: driver === "local" ? "active" : "inactive",
        dir: measured.root,
        uploadsDirOverride: r2.uploadsDirOverride,
        accessible: measured.accessible,
        accessError: measured.accessError,
        usage: {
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
        errors: [measured.accessError, measured.walkError].filter((x): x is string => x !== null),
      },
      {
        id: "r2",
        name: "Cloudflare R2",
        status: driver === "r2" ? "active" : r2.configured ? "dormant_configured" : "not_configured",
        driverState: "implemented_dormant",
        envs: r2.vars,
        publicBaseUrl: r2.publicBaseUrl,
        testable: true,
        notes: [
          "Driver is fully implemented (src/lib/storage/r2.ts) and activates at boot when STORAGE_MODE=r2 — no runtime switch in Phase 0.",
          "The legacy /uploads/** redirect layer is implemented in src/proxy.ts and activates with the same env flip.",
        ],
      },
      {
        id: "bunny",
        name: "Bunny.net",
        status: "not_integrated",
        driverState: "not_implemented",
        envs: null,
        publicBaseUrl: null,
        testable: false,
        notes: [
          "Future integration (not authorized in Phase 0) — no Bunny driver exists and no credentials are requested or stored.",
          "Planned shape: a generic S3-compatible driver for Bunny Storage plus a separate Pull-Zone/CDN config surface.",
        ],
      },
    ],
  };

  return ok(payload);
});
