import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireAdmin, requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { listMigrationJobs, createMigrationJob, isMigrationProvider, migrationKeyPrefix } from "@/lib/media/migration";
import { ensureMigrationWorker, workerRunning } from "@/lib/media/migration-runner";
import { readJsonBody, bodyStr } from "@/lib/media/reauth";
import type { MediaInfraMigrationJobsData, MediaInfraMigrationCreateData } from "@/lib/types/api-contract";

// ============================================================================
// GET  /api/admin/media-infra/migration/jobs — list migration jobs + worker
// POST /api/admin/media-infra/migration/jobs — create + start a migration job.
// ----------------------------------------------------------------------------
// POST body: { source, destination, rollbackWindowHours? }. Creation performs
// ZERO object operations — it snapshots the eligible set into
// StorageMigrationJob + items and hands the job to the bounded IN-PROCESS
// worker (migration-runner.ts: 2 concurrent items, 3 attempts per item, per-op
// timeouts). Object work NEVER runs inside this request (spec §8). The
// response returns immediately with the job summary; progress is tracked
// through the job routes.
//
// RBAC: media.infra (MFA-gated). POST rate-limited (4/hour — job creation is
// deliberate). Audited: action "media.migration.job_create".
// ============================================================================

export const dynamic = "force-dynamic";

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "media-migration-jobs", 120);
  await requireAdmin();
  const jobs = await listMigrationJobs(50);
  const data: MediaInfraMigrationJobsData = { jobs, workerRunning: workerRunning() };
  return ok(data);
});

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "media-migration-create", 4, 3_600_000);
  const admin = await requireCap("media.infra");

  const body = await readJsonBody(req);
  const source = bodyStr(body, "source", "source provider");
  const destination = bodyStr(body, "destination", "destination provider");
  if (!isMigrationProvider(source) || !isMigrationProvider(destination)) {
    throw new ApiError(400, "VALIDATION", 'source/destination must each be "local", "r2" or "bunny"');
  }
  if (source === destination) {
    throw new ApiError(400, "SAME_PROVIDER", "Source and destination must differ");
  }
  const rollbackWindowHours =
    typeof body.rollbackWindowHours === "number" && Number.isInteger(body.rollbackWindowHours) && body.rollbackWindowHours >= 1 && body.rollbackWindowHours <= 24 * 30
      ? body.rollbackWindowHours
      : 168;
  const keyPrefix = migrationKeyPrefix(typeof body.keyPrefix === "string" ? body.keyPrefix : null);

  const result: MediaInfraMigrationCreateData = await createMigrationJob({
    source,
    destination,
    adminId: admin.id,
    rollbackWindowHours,
    keyPrefix,
  });

  // Hand the job to the bounded worker — the request itself does no file work.
  ensureMigrationWorker();

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "media.migration.job_create",
    entityType: "media_migration",
    entityId: result.jobId,
    after: { ...result, rollbackWindowHours },
  });

  return ok(result);
});
