// ============================================================================
// src/lib/media/reauth.ts — PHASE 2B privileged re-authentication gate.
// ----------------------------------------------------------------------------
// SERVER-ONLY. The shared server-side gate for every DESTRUCTIVE media
// operation (deletion confirmation, GC enqueue, cache purge, migration
// rollback): current-password re-verification (uniform failure — no account
// oracle) + a LIVE TOTP code from the confirmed enrollment whose time-step is
// burned immediately (the same 6 digits can never be replayed at this or any
// other gate) + a TYPED confirmation token.
//
// The RBAC layer (requireCap("media.infra")) has already enforced the
// capability + MFA enrollment gate by the time this runs. Recovery codes are
// NOT accepted for destructive media operations (identical contract to the
// deployment-mode gate).
// ============================================================================

import { NextRequest } from "next/server";
import { ApiError } from "@/lib/api";
import { db } from "@/lib/db";
import { consumeTotpCounter, getMfaEnrollment, verifyAdminPassword, verifyTotpForSecretEncDetailed } from "@/lib/mfa";

/** Body shape every destructive media route accepts (typed token + reason +
 * credentials). */
export type PrivilegedBody = { confirm?: unknown; password?: unknown; code?: unknown; reason?: unknown };

/**
 * Enforce the full privileged gate. Throws (envelope-shaped ApiError) on any
 * failure; returns the trimmed reason when the gate passes.
 */
export async function requirePrivilegedReAuth(
  admin: { id: string },
  body: PrivilegedBody,
  expectedConfirm: string
): Promise<string> {
  // Typed confirmation — an exact token, checked BEFORE credentials so a
  // wrong token never burns a valid TOTP code.
  const confirm = typeof body.confirm === "string" ? body.confirm.trim() : "";
  if (confirm !== expectedConfirm) {
    throw new ApiError(400, "CONFIRM_REQUIRED", `Typed confirmation is required — type exactly ${expectedConfirm}`);
  }

  // Current password (uniform failure — never reveals which part failed).
  const password = typeof body.password === "string" ? body.password : "";
  const row = await db.adminUser.findUnique({ where: { id: admin.id } });
  if (!row || !(await verifyAdminPassword(password, row.passwordHash))) {
    throw new ApiError(401, "INVALID_CREDENTIALS", "Current password is incorrect");
  }

  // Live TOTP from the confirmed enrollment, burned immediately.
  const enrollment = await getMfaEnrollment(admin.id);
  if (!enrollment || !enrollment.confirmedAt) {
    throw new ApiError(403, "MFA_NOT_ENROLLED", "Two-factor authentication must be enabled on your account for destructive media operations (Settings → Security).");
  }
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const verdict = verifyTotpForSecretEncDetailed(enrollment.secretEnc, code);
  if (!verdict.ok || verdict.counter == null) {
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }
  const burned = await consumeTotpCounter(admin.id, verdict.counter);
  if (!burned) {
    // Replayed step — reject identically to a wrong code (no oracle).
    throw new ApiError(401, "INVALID_CODE", "That code didn't match — check your authenticator app and try again");
  }

  const reason = typeof body.reason === "string" ? body.reason.trim() : "";
  if (reason.length < 10 || reason.length > 500) {
    throw new ApiError(400, "VALIDATION", "A reason of 10-500 characters is required (recorded permanently)");
  }
  return reason;
}

/** Shared JSON body parse (tolerates empty bodies → {}). */
export async function readJsonBody(req: NextRequest): Promise<Record<string, unknown>> {
  try {
    const parsed = await req.json();
    if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    /* empty or invalid body → {} */
  }
  return {};
}

/** Standard string field extraction with validation. */
export function bodyStr(body: Record<string, unknown>, key: string, label?: string, opts: { required?: boolean } = {}): string {
  const v = body[key];
  if (typeof v === "string" && v.trim() !== "") return v.trim();
  if (opts.required !== false) throw new ApiError(400, "VALIDATION", `${label ?? key} is required`);
  return "";
}
