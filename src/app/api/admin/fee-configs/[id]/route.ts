import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr, str, parseFeeStagesInput } from "@/app/api/admin/_helpers";
import { requireAdminReAuth } from "@/lib/mfa";
import { toJson } from "@/lib/json";
import {
  invalidatePlatformFeeConfigCache,
  parseStages,
  validateStages,
  type FeeStage,
} from "@/lib/platform-fee";

// ============================================================================
// PROGRESSIVE PLATFORM PRICING — amend / remove a version (2026-12-25 build).
// ----------------------------------------------------------------------------
// PATCH   /api/admin/fee-configs/[id]  {password, code, name?, note?, stages?, minFeeMinor?}
// DELETE  /api/admin/fee-configs/[id]  {password, code}
//
// Both require commission.manage + FULL RE-AUTH (current password + a LIVE
// TOTP code whose time-step is burned — requireAdminReAuth), the same gate
// as activation. Every change lands in the audit trail as fee_config.edit /
// fee_config.remove with full before/after snapshots, so the per-version
// change log (POST /[id]/log) stays complete.
//
// FINANCIAL IMMUTABILITY RULE — the line the whole fee engine is built on:
// a version that has priced at least one ORDER is frozen history, because
// those orders reference it by feeConfigVersion for attribution/reporting.
//   • priced orders  → stages/minFeeMinor are IMMUTABLE (409 IMMUTABLE);
//                      name/note remain editable (display metadata only).
//   • never priced   → the full version is a draft: stages, minFee, name and
//                      note can all be amended in place (the 2026-12-25
//                      owner-requested amendment flow — no need to mint a new
//                      version for every typo), and the draft can be REMOVED.
//   • active version → cannot be removed (activate another version first);
//                      its stages stay amendable only while it has priced
//                      zero orders (orders priced after the amendment keep
//                      their frozen per-order snapshots regardless).
// Orders already priced are never recomputed — they keep the fee amounts
// frozen at checkout. Deleting a priced/active version is impossible by
// design; deleting a draft is a hard delete and its version number is never
// reused (next version = max(remaining)+1).
// ============================================================================

/** Count orders priced under a version — the immutability oracle. */
async function countOrdersPriced(version: number): Promise<number> {
  return db.order.count({ where: { feeConfigVersion: version } });
}

/** Snapshot a row for the audit trail (normalized integer stages). */
function snapshot(row: { version: number; name: string; stagesJson: string; minFeeMinor: number; note: string | null; createdByEmail: string | null }) {
  return {
    version: row.version,
    name: row.name,
    stages: parseStages(row.stagesJson),
    minFeeMinor: row.minFeeMinor,
    note: row.note,
    createdByEmail: row.createdByEmail,
  };
}

export const PATCH = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  rateLimit(req, "fee-config-amend", 10);
  const admin = await requireCap("commission.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  // ---- full re-auth: password + live TOTP (burned on success) ----
  const password = reqStr(body, "password", "Current password");
  const code = reqStr(body, "code", "Authenticator code");
  await requireAdminReAuth(admin.id, password, code);

  const target = await db.platformFeeConfig.findUnique({ where: { id } });
  if (!target) throw new ApiError(404, "NOT_FOUND", "Fee config not found");

  const pricedOrders = await countOrdersPriced(target.version);
  const stagesLocked = pricedOrders > 0;

  // ---- resolve the patch fields (absent field = unchanged) ----
  const data: { name?: string; note?: string | null; stagesJson?: string; minFeeMinor?: number } = {};
  const touchedStages = body.stages !== undefined;
  const touchedMinFee = body.minFeeMinor !== undefined;

  if (body.name !== undefined) {
    const name = str(body, "name");
    if (name == null) throw new ApiError(400, "VALIDATION", "name must be a non-empty string");
    data.name = name;
  }
  if (body.note !== undefined) {
    const raw = body.note;
    if (raw != null && typeof raw !== "string") throw new ApiError(400, "VALIDATION", "note must be a string or null");
    const note = typeof raw === "string" ? raw.trim() : null;
    data.note = note === "" ? null : note;
  }
  if (touchedStages || touchedMinFee) {
    if (stagesLocked) {
      throw new ApiError(
        409,
        "IMMUTABLE",
        `Version ${target.version} has priced ${pricedOrders} order${pricedOrders === 1 ? "" : "s"} — its fee mathematics is frozen history. Only the name and note can be amended; create a new version for pricing changes.`
      );
    }
  }
  if (touchedStages) {
    const stages: FeeStage[] = parseFeeStagesInput(body.stages);
    const check = validateStages(stages);
    if (!check.ok) throw new ApiError(400, "VALIDATION", check.error ?? "Invalid stages");
    data.stagesJson = toJson(stages);
  }
  if (touchedMinFee) {
    const raw = body.minFeeMinor;
    const n = typeof raw === "number" ? raw : parseFloat(String(raw));
    if (raw == null || !Number.isFinite(n)) {
      throw new ApiError(400, "VALIDATION", "minFeeMinor must be a number (minor units, e.g. 100 = RM1.00)");
    }
    const minFeeMinor = Math.round(n);
    if (minFeeMinor < 0 || minFeeMinor > 100_000) {
      throw new ApiError(400, "VALIDATION", "minFeeMinor must be 0–RM1,000");
    }
    data.minFeeMinor = minFeeMinor;
  }

  if (Object.keys(data).length === 0) {
    throw new ApiError(400, "NOTHING_TO_CHANGE", "Nothing to amend — send name, note, stages or minFeeMinor");
  }

  const before = snapshot(target);
  const updated = await db.platformFeeConfig.update({ where: { id }, data });
  const after = snapshot(updated);

  // Stage/minimum changes move live pricing (when active) or the draft that
  // will price future orders — drop the 60 s config cache either way.
  if (touchedStages || touchedMinFee) {
    invalidatePlatformFeeConfigCache();
  }

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_config.edit",
    entityType: "platform_fee_config",
    entityId: updated.id,
    before,
    after,
  });

  return ok({
    amended: true,
    version: updated.version,
    config: {
      id: updated.id,
      version: updated.version,
      name: updated.name,
      stages: parseStages(updated.stagesJson),
      minFeeMinor: updated.minFeeMinor,
      isActive: updated.isActive,
      effectiveFrom: updated.effectiveFrom,
      effectiveTo: updated.effectiveTo,
      createdByEmail: updated.createdByEmail,
      note: updated.note,
      createdAt: updated.createdAt,
    },
  });
});

export const DELETE = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  rateLimit(req, "fee-config-remove", 10);
  const admin = await requireCap("commission.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  // ---- full re-auth: password + live TOTP (burned on success) ----
  const password = reqStr(body, "password", "Current password");
  const code = reqStr(body, "code", "Authenticator code");
  await requireAdminReAuth(admin.id, password, code);

  const target = await db.platformFeeConfig.findUnique({ where: { id } });
  if (!target) throw new ApiError(404, "NOT_FOUND", "Fee config not found");

  if (target.isActive) {
    throw new ApiError(
      409,
      "ACTIVE_CANNOT_REMOVE",
      "The active fee version cannot be removed — activate another version first (removal would silently drop the platform to legacy fallback pricing)."
    );
  }

  const pricedOrders = await countOrdersPriced(target.version);
  if (pricedOrders > 0) {
    throw new ApiError(
      409,
      "IMMUTABLE",
      `Version ${target.version} has priced ${pricedOrders} order${pricedOrders === 1 ? "" : "s"} — it is financial history and can never be removed.`
    );
  }

  const before = snapshot(target);
  await db.platformFeeConfig.delete({ where: { id } });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_config.remove",
    entityType: "platform_fee_config",
    entityId: target.id,
    before,
    after: null,
  });

  // Not active → the config cache is unaffected; no invalidation needed.

  return ok({ removed: true, version: target.version });
});
