import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireAdminUngated } from "@/lib/auth";
import { db } from "@/lib/db";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import {
  consumeTotpCounter,
  getMfaEnrollment,
  verifyAdminPassword,
  verifyTotpForSecretEncDetailed,
} from "@/lib/mfa";
import { grantLogUnlock, LOG_UNLOCK_TTL_MS } from "@/lib/update-center/log-gate";
import type { UpdateLogsUnlockBody, UpdateLogsUnlockData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/updates/logs/unlock { password, code } — MFA re-verification
// that unlocks the sanitized Deployment Log for 15 minutes.
//
// Re-auth contract mirrors /api/admin/mfa/disable: current password (uniform
// failure — no account oracle) + a LIVE TOTP code from the confirmed
// enrollment. The code's time-step is burned immediately (consumeTotpCounter)
// so the same 6 digits can never be replayed — here or at any other gate.
// Recovery codes are deliberately NOT accepted: the deployment log is the
// highest-sensitivity surface in the Update Center.
export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-log-unlock", 10);
  const admin = await requireAdminUngated();
  const body = (await readBody(req)) as UpdateLogsUnlockBody & Record<string, unknown>;
  const password = reqStr(body, "password", "Current password");
  const code = reqStr(body, "code", "Authenticator code");

  // Current-password reauthentication (uniform failure — no oracle).
  const row = await db.adminUser.findUnique({ where: { id: admin.id } });
  if (!row || !(await verifyAdminPassword(password, row.passwordHash))) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Current password is incorrect");
  }

  const enrollment = await getMfaEnrollment(admin.id);
  if (!enrollment || !enrollment.confirmedAt) {
    throw new ApiError(
      403,
      "MFA_NOT_ENROLLED",
      "Two-factor authentication must be enabled on your account to unlock the deployment log (Settings → Security)."
    );
  }

  const verdict = verifyTotpForSecretEncDetailed(enrollment.secretEnc, code);
  if (!verdict.ok) {
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }

  // Burn the step immediately — the same code must never unlock twice.
  // FIX 2026-12-09: the missing `await` made this a fire-and-forget Promise
  // (always truthy) — the single-use enforcement silently never fired and a
  // code could be replayed within its 30 s window. Found while replay-testing
  // the new pipeline LIVE toggle (same pattern, same fix).
  const burned = await consumeTotpCounter(admin.id, verdict.counter!);
  if (!burned) {
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }

  const unlockedUntil = grantLogUnlock(admin.id, LOG_UNLOCK_TTL_MS);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "update-center.log.unlocked",
    entityType: "deployment_log",
    entityId: admin.id,
    meta: { unlockedUntil, ttlMs: LOG_UNLOCK_TTL_MS },
  });

  const payload: UpdateLogsUnlockData = { unlockedUntil, ttlMs: LOG_UNLOCK_TTL_MS };
  return ok(payload);
});
