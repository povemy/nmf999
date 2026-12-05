import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody } from "@/app/api/admin/_helpers";
import { getPspFeeEstimates, savePspFeeEstimates } from "@/lib/platform-fee";
import { CHECKOUT_PAYMENT_METHODS } from "@/lib/payment-methods";

// ============================================================================
// PSP FEE ESTIMATE SCHEDULE — admin-configured ESTIMATED provider rates used
// ONLY for seller-facing previews (display-only; actual charges are booked
// from provider data via T1/T8, never from this schedule).
//
// GET /api/admin/psp-fee-schedule  (commission.manage)
// PUT /api/admin/psp-fee-schedule (commission.manage) — { methods: {key:{percent,fixedMinor}}, default?, note? }
//
// HONESTY RULE: the platform NEVER invents provider rates. The schedule ships
// EMPTY; estimates display only after an administrator enters rates from an
// actual provider price sheet/contract, and every estimate is labelled as an
// estimate with actuals confirmed by the provider.
// ============================================================================

export const GET = handle(async () => {
  await requireCap("commission.manage");
  const schedule = await getPspFeeEstimates();
  return ok({
    schedule,
    methodOptions: CHECKOUT_PAYMENT_METHODS.map((m) => ({ key: m.id, label: m.label })),
  });
});

export const PUT = handle(async (req: NextRequest) => {
  const admin = await requireCap("commission.manage");
  const body = await readBody(req);

  const methods: Record<string, { percent: number; fixedMinor: number }> = {};
  const rawMethods = body.methods;
  if (rawMethods != null && typeof rawMethods !== "object" && !Array.isArray(rawMethods)) {
    throw new ApiError(400, "VALIDATION", "methods must be an object keyed by payment-method key");
  }
  const validKeys = new Set<string>(CHECKOUT_PAYMENT_METHODS.map((m) => m.id));
  for (const [key, value] of Object.entries((rawMethods ?? {}) as Record<string, unknown>)) {
    if (!validKeys.has(key)) throw new ApiError(400, "VALIDATION", `Unknown payment method key: ${key}`);
    const o = (value ?? {}) as Record<string, unknown>;
    const percent = Number(o.percent ?? 0);
    const fixedMinor = Math.round(Number(o.fixedMinor ?? 0));
    if (!Number.isFinite(percent) || percent < 0 || percent > 20) throw new ApiError(400, "VALIDATION", `${key}: percent must be 0–20`);
    if (fixedMinor < 0 || fixedMinor > 100_000) throw new ApiError(400, "VALIDATION", `${key}: fixedMinor must be ≥ 0`);
    methods[key] = { percent, fixedMinor };
  }

  let def: { percent: number; fixedMinor: number } | null = null;
  if (body.default != null) {
    const o = body.default as Record<string, unknown>;
    const percent = Number(o.percent ?? 0);
    const fixedMinor = Math.round(Number(o.fixedMinor ?? 0));
    if (!Number.isFinite(percent) || percent < 0 || percent > 20) throw new ApiError(400, "VALIDATION", "default.percent must be 0–20");
    def = { percent, fixedMinor };
  }

  const before = await getPspFeeEstimates();
  await savePspFeeEstimates({ methods, default: def, note: typeof body.note === "string" ? body.note : undefined });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "psp_fee_schedule.update",
    entityType: "setting",
    entityId: "psp.fee_estimates",
    before,
    after: { methods, default: def },
  });
  return ok({ schedule: await getPspFeeEstimates() });
});
