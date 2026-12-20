import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { controlMigrationJob, ensureMigrationWorker } from "@/lib/media/migration-runner";
import { rollbackMigrationJob } from "@/lib/media/migration";
import { requirePrivilegedReAuth, readJsonBody, bodyStr } from "@/lib/media/reauth";
import type { MediaInfraMigrationControlData } from "@/lib/types/api-contract";

// ============================================================================
// POST /api/admin/media-infra/migration/jobs/[id]/control — job control.
// ----------------------------------------------------------------------------
// Body: { action: "pause" | "resume" | "cancel" | "retry-failed" | "rollback",
//         confirm?: "ROLLBACK", password?: string, code?: string }.
//
//   pause/resume/cancel/retry-failed — media.infra cap (+MFA gate) only:
//   bounded queue operations, no file bytes move.
//   rollback — the PRIVILEGED direction (it rewrites business-row URLs back
//   and re-points the registry): full re-auth gate (typed "ROLLBACK" + current
//   password + LIVE burned TOTP + reason) — identical to deletion confirm.
//
// Rollback only inside the job's window (default 168h after completion) and
// never deletes SOURCE objects (they were never touched); destination copies
// made by the migration are removed best-effort. Every action audited.
// ============================================================================

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  rateLimit(req, "media-migration-control", 20);
  const admin = await requireCap("media.infra");

  const { id: jobId } = await ctx.params;
  const body = await readJsonBody(req);
  const action = bodyStr(body, "action", "action");

  const allowed = ["pause", "resume", "cancel", "retry-failed", "rollback"] as const;
  if (!allowed.includes(action as (typeof allowed)[number])) {
    throw new ApiError(400, "VALIDATION", `action must be one of ${allowed.join(", ")}`);
  }

  if (action === "rollback") {
    // Privileged gate — typed token + credentials, exactly like deletion
    // confirmation (rollback is a business-visible URL transition).
    const reason = await requirePrivilegedReAuth(admin, body, "ROLLBACK");
    const outcome = await rollbackMigrationJob({ jobId, adminId: admin.id });

    await auditAdmin({
      adminId: admin.id,
      adminEmail: admin.email,
      action: "media.migration.rollback",
      entityType: "media_migration",
      entityId: jobId,
      before: { reason },
      after: outcome,
    });

    const data: MediaInfraMigrationControlData = {
      jobId,
      status: "rolled_back",
      note: `Rolled back ${outcome.rolledBackItems} item(s); ${outcome.skippedItems} skipped. ${outcome.errors.length} row-level notes.`,
      rollback: outcome,
    };
    return ok(data);
  }

  try {
    const result = await controlMigrationJob({ jobId, action: action as "pause" | "resume" | "cancel" | "retry-failed" });
    await auditAdmin({
      adminId: admin.id,
      adminEmail: admin.email,
      action: "media.migration.control",
      entityType: "media_migration",
      entityId: jobId,
      after: { action, status: result.status, note: result.note },
    });
    const data: MediaInfraMigrationControlData = { jobId, status: result.status, note: result.note };
    return ok(data);
  } catch (e) {
    // controlMigrationJob throws plain Errors — surface them as 409s.
    throw new ApiError(409, "CONTROL_REFUSED", e instanceof Error ? e.message : "control action refused");
  }
});
