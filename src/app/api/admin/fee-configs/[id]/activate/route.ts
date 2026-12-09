import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import {
  consumeTotpCounter,
  getMfaEnrollment,
  verifyAdminPassword,
  verifyTotpForSecretEncDetailed,
} from "@/lib/mfa";
import { invalidatePlatformFeeConfigCache } from "@/lib/platform-fee";

// POST /api/admin/fee-configs/[id]/activate {password, code} — activate a
// version exclusively (commission.manage + FULL RE-AUTH).
//
// Activation swaps the LIVE fee mathematics for every new order on the
// platform — the money-impacting equivalent of the Update Center's LIVE
// pipeline switch. Since the 2026-12-11 fee consolidation this action
// therefore re-verifies identity server-side, mirroring
// /api/admin/updates/mode: current password (uniform failure — no account
// oracle) + a LIVE TOTP code from the confirmed enrollment whose time-step
// is burned immediately (consumeTotpCounter) so the same 6 digits can never
// authorize twice. Recovery codes are NOT accepted.
//
// The previously active row (if any) is deactivated with effectiveTo = now
// and kept forever as immutable history. New orders are priced under the new
// version from the next checkout; historical orders keep their frozen
// snapshots (never recomputed).
export const POST = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  rateLimit(req, "fee-config-activate", 10);
  const admin = await requireCap("commission.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  // ---- full re-auth: password + live TOTP (burned on success) ----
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
      "Two-factor authentication must be enabled on your account to activate a fee version (Settings → Security)."
    );
  }

  const verdict = verifyTotpForSecretEncDetailed(enrollment.secretEnc, code);
  if (!verdict.ok) {
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }
  const burned = await consumeTotpCounter(admin.id, verdict.counter!);
  if (!burned) {
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }

  // ---- exclusive activation ----
  const target = await db.platformFeeConfig.findUnique({ where: { id } });
  if (!target) throw new ApiError(404, "NOT_FOUND", "Fee config not found");

  const now = new Date();
  const before = await db.platformFeeConfig.findFirst({ where: { isActive: true } });

  await db.$transaction(async (tx) => {
    if (before && before.id !== target.id) {
      await tx.platformFeeConfig.update({ where: { id: before.id }, data: { isActive: false, effectiveTo: now } });
    }
    await tx.platformFeeConfig.update({ where: { id: target.id }, data: { isActive: true, effectiveFrom: now, effectiveTo: null } });
  });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_config.activate",
    entityType: "platform_fee_config",
    entityId: target.id,
    before: before ? { version: before.version, id: before.id } : null,
    after: { version: target.version, id: target.id },
  });
  invalidatePlatformFeeConfigCache();
  return ok({ activated: true, version: target.version, deactivatedVersion: before?.version ?? null });
});
