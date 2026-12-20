import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { planMigration, isMigrationProvider, migrationKeyPrefix } from "@/lib/media/migration";
import { readJsonBody, bodyStr } from "@/lib/media/reauth";
import type { MediaInfraMigrationDryRunBody, MediaInfraMigrationPlanData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/migration/dry-run — PHASE 2B migration
// inventory (spec §7 step 3). READ-ONLY: eligible/skipped asset lists, file
// counts + total bytes, destination-key mapping, configuration + URL-transition
// warnings. Zero writes, zero network calls.
//
// RBAC: media.infra (MFA-gated). Rate limit 30/min (DB-only reads). Audited
// with the counts (the eligible list can be large — it stays in the response,
// not the audit row).
// ============================================================================

export const dynamic = "force-dynamic";

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-migration-dryrun", 30);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const source = bodyStr(body, "source", "source provider");
  const destination = bodyStr(body, "destination", "destination provider");
  if (!isMigrationProvider(source) || !isMigrationProvider(destination)) {
    throw new ApiError(400, "VALIDATION", 'source/destination must each be "local", "r2" or "bunny"');
  }
  const keyPrefix = migrationKeyPrefix(typeof body.keyPrefix === "string" ? body.keyPrefix : null);
  const payloadBody: MediaInfraMigrationDryRunBody = { source, destination, keyPrefix: keyPrefix ?? undefined };

  const plan = (await planMigration(payloadBody.source, payloadBody.destination, { keyPrefix })) as MediaInfraMigrationPlanData;

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.migration.dry_run",
    entityType: "media_migration",
    entityId: `${payloadBody.source}->${payloadBody.destination}`,
    after: {
      source: payloadBody.source,
      destination: payloadBody.destination,
      keyPrefix,
      totalObjects: plan.totalObjects,
      totalBytes: plan.totalBytes,
      unknownSizeObjects: plan.unknownSizeObjects,
      skippedCount: plan.skipped.length,
      warnings: plan.warnings,
    },
  });

  return ok(plan);
});
