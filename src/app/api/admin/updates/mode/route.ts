import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import {
  consumeTotpCounter,
  getMfaEnrollment,
  verifyAdminPassword,
  verifyTotpForSecretEncDetailed,
} from "@/lib/mfa";
import { effectiveSafeMode, writeDeployModeOverride, type DeployMode } from "@/lib/update-center/mode";
import { isTerminal, readDeploymentState } from "@/lib/update-center/state";
import type { UpdateModeBody, UpdateModeData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/mode { mode: "live" | "drill", password?, code? }
//
// Switches the deployment pipeline between DRILL (activation + service
// restarts simulated) and LIVE (real activation, real restarts, automatic
// rollback on failed health checks).
//
//   • LIVE is the privileged direction: current-password reauthentication
//     (uniform failure — no account oracle) + a LIVE TOTP code from the
//     confirmed enrollment, whose time-step is burned immediately
//     (consumeTotpCounter) so the same 6 digits can never be replayed at
//     this or any other gate. Recovery codes are NOT accepted — identical
//     contract to the deployment-log unlock.
//   • DRILL is a safe de-escalation: admin session + system.update cap only.
//   • Refused while a deployment is running (the job's mode is frozen at
//     spawn; blocking keeps the UI and the job record coherent).
//   • Persisted as a runtime override (state/deploy-mode.json) + audit
//     trail (state/deploy-mode-audit.jsonl) + admin activity log.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-mode", 10);
  const admin = await requireCap("system.update");
  const body = (await readBody(req)) as UpdateModeBody & Record<string, unknown>;
  const mode = reqStr(body, "mode", "Pipeline mode") as DeployMode;

  if (mode !== "live" && mode !== "drill") {
    throw new ApiError(400, "INVALID_MODE", "mode must be \"live\" or \"drill\"");
  }

  // Never switch mid-deployment — the running job's posture is frozen.
  const active = readDeploymentState();
  if (active && !isTerminal(active.status)) {
    throw new ApiError(
      409,
      "DEPLOYMENT_ACTIVE",
      `Deployment ${active.jobId} is running — wait for it to finish before changing the pipeline mode`
    );
  }

  const from: DeployMode = effectiveSafeMode() ? "drill" : "live";
  if (from === mode) {
    // Idempotent no-op: report the current posture without an audit entry.
    const payload: UpdateModeData = {
      mode,
      safeMode: mode !== "live",
      changedAt: null,
      changedBy: null,
    };
    return ok(payload);
  }

  if (mode === "live") {
    // Privileged direction — full re-auth (mirror of the log-unlock gate).
    const password = reqStr(body, "password", "Current password");
    const code = reqStr(body, "code", "Authenticator code");

    const row = await db.adminUser.findUnique({ where: { id: admin.id } });
    if (!row || !(await verifyAdminPassword(password, row.passwordHash))) {
      throw new ApiError(401, "INVALID_CREDENTIALS", "Current password is incorrect");
    }

    const enrollment = await getMfaEnrollment(admin.id);
    if (!enrollment || !enrollment.confirmedAt) {
      throw new ApiError(
        403,
        "MFA_NOT_ENROLLED",
        "Two-factor authentication must be enabled on your account to enable LIVE mode (Settings → Security)."
      );
    }

    const verdict = verifyTotpForSecretEncDetailed(enrollment.secretEnc, code);
    if (!verdict.ok) {
      throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
    }

    // Burn the step immediately — the same code must never authorize twice.
    // NOTE: consumeTotpCounter is async; WITHOUT the await the returned
    // Promise is always truthy and the replay guard silently never fires
    // (bug found by live replay testing 2026-12-09 — same fix applied to the
    // log-unlock route below).
    const burned = await consumeTotpCounter(admin.id, verdict.counter!);
    if (!burned) {
      throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
    }
  }

  const record = writeDeployModeOverride(mode, admin.email, from);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "update-center.mode.changed",
    entityType: "update_pipeline",
    entityId: mode,
    meta: { from, to: mode },
  });

  const payload: UpdateModeData = {
    mode,
    safeMode: mode !== "live",
    changedAt: record.changedAt,
    changedBy: record.changedBy,
  };
  return ok(payload);
});
