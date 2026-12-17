import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { registryStats } from "@/lib/media/registry";
import type { MediaLibraryStatsData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/library/stats — Phase 1 registry aggregates.
// ----------------------------------------------------------------------------
// Total registered assets + registered storage bytes, provider/type/source
// splits, the three reference-coverage tiers (referenced / scanned-no-refs /
// never-scanned), missing files, latest registrations and the last backfill /
// reconcile timestamps. DB aggregates ONLY — no disk walks on request paths.
// Registered storage usage is MANAGED-uploads usage, deliberately distinct
// from the VPS disk metric on the Overview tab.
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-library-stats", 120);
  await requireAdmin();

  const registry = await registryStats();

  const payload: MediaLibraryStatsData = {
    registry,
    registryNote:
      "The registry tracks centrally managed uploaded files only (storage-seam writes). It does not include external third-party URLs, repository static assets (/gen, /stores, /banners, /products), or Base64 media embedded in Postgres (return evidence, proof of delivery, shipment labels) — those categories remain outside the registry in Phase 1.",
  };

  return ok(payload);
});
