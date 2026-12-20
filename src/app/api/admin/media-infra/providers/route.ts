import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { activeStorageDriver, r2EnvSnapshot, bunnyEnvSnapshot } from "@/lib/media/config";
import { measureUploads } from "@/lib/media/stats";
import { lastProviderTestResults } from "@/lib/media/provider-test";
import type { MediaInfraProvidersData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/providers — Phase 0 provider visibility,
// extended by PHASE 2A (2026-12-20) with the real Bunny.net driver surface.
// ----------------------------------------------------------------------------
// Read-only (requireAdmin). Local Filesystem + Cloudflare R2 + Bunny.net.
// Credential presence is boolean-only; the values surfaced are non-secret:
// the uploads directory, R2_PUBLIC_BASE_URL, and the Bunny zone name /
// region / storage host / Pull Zone hostname. The Storage Zone password is
// presence-only and its value NEVER leaves the server process.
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
  const bunny = bunnyEnvSnapshot();
  const driver = activeStorageDriver();

  // Most recent audited connection-test outcome per provider (null = never
  // tested) — honest "last test" status with zero new persistence surfaces.
  const lastTests = await lastProviderTestResults(["r2", "bunny"]);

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
        lastTest: lastTests.r2 ?? null,
        notes: [
          "Driver is fully implemented (src/lib/storage/r2.ts) and activates at boot when STORAGE_MODE=r2 — no runtime switch exists.",
          "The legacy /uploads/** redirect layer is implemented in src/proxy.ts and activates with the same env flip.",
        ],
      },
      {
        id: "bunny",
        name: "Bunny.net",
        status: driver === "bunny" ? "active" : bunny.configured ? "configured" : "not_configured",
        driverState: driver === "bunny" ? "implemented_active" : "implemented_dormant",
        envs: bunny.vars,
        regionValid: bunny.regionValid,
        storageZone: bunny.storageZone,
        region: bunny.region,
        storageHost: bunny.storageHost,
        cdnBaseUrl: bunny.cdnBaseUrl,
        testable: true,
        lastTest: lastTests.bunny ?? null,
        notes: [
          "Driver implemented (PHASE 2A, src/lib/storage/bunny.ts) using Bunny's native HTTP Storage API — the S3-compatible endpoint is deliberately NOT used in this phase.",
          "Objects are PUT to the Storage Zone with the zone password in the server-side AccessKey header (never the global Bunny account API key) and served through the connected Pull Zone — BUNNY_CDN_BASE_URL + /uploads/….",
          "The same legacy /uploads/** reverse-proxy redirect maps old rows onto Bunny keys (identical uploads/ key prefix); the Storage API endpoint is never a public media URL.",
        ],
      },
    ],
  };

  return ok(payload);
});
