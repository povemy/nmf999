import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody } from "@/app/api/admin/_helpers";
import { getPspFeeEstimates, savePspFeeEstimates, MAX_PSP_BPS, type PspFeeRate } from "@/lib/platform-fee";
import { percentToBps } from "@/lib/money";
import { CHECKOUT_PAYMENT_METHODS } from "@/lib/payment-methods";

// ============================================================================
// PSP FEE ESTIMATE SCHEDULE — admin-configured ESTIMATED provider rates used
// ONLY for seller-facing previews (display-only; actual charges are booked
// from provider data via T1/T8, never from this schedule).
//
// GET /api/admin/psp-fee-schedule  (commission.manage)
// PUT /api/admin/psp-fee-schedule (commission.manage) — { methods: {key:{bps,fixedMinor}}, default?, note? }
//
// HONESTY RULE: the platform NEVER invents provider rates. The schedule ships
// EMPTY; estimates display only after an administrator enters rates from an
// actual provider price sheet/contract, and every estimate is labelled as an
// estimate with actuals confirmed by the provider.
//
// INTEGER CONTRACT: rates are INTEGER basis points (1% = 100 bps). The legacy
// float {percent} input shape is accepted ONLY when exactly convertible
// (≤ 2 decimal places) — never silently rounded.
// ============================================================================

function parseRateInput(value: unknown, label: string): PspFeeRate {
  const o = (value ?? {}) as Record<string, unknown>;
  const fixedMinor = Math.round(Number(o.fixedMinor ?? 0));
  if (!Number.isInteger(fixedMinor) || fixedMinor < 0 || fixedMinor > 100_000) {
    throw new ApiError(400, "VALIDATION", `${label}: fixedMinor must be an integer ≥ 0`);
  }
  let bps: number | null = null;
  if (o.bps != null) {
    bps = Number(o.bps);
    if (!Number.isInteger(bps)) throw new ApiError(400, "VALIDATION", `${label}: bps must be an INTEGER (1% = 100 bps)`);
  } else if (o.percent != null) {
    bps = percentToBps(Number(o.percent));
    if (bps == null) throw new ApiError(400, "VALIDATION", `${label}: percent must have at most 2 decimal places (or send integer bps)`);
  }
  if (bps == null) throw new ApiError(400, "VALIDATION", `${label}: bps (integer basis points) is required`);
  if (bps < 0 || bps > MAX_PSP_BPS) throw new ApiError(400, "VALIDATION", `${label}: bps must be 0–${MAX_PSP_BPS} (0–20%)`);
  return { bps, fixedMinor };
}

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

  const methods: Record<string, PspFeeRate> = {};
  const rawMethods = body.methods;
  if (rawMethods != null && typeof rawMethods !== "object" && !Array.isArray(rawMethods)) {
    throw new ApiError(400, "VALIDATION", "methods must be an object keyed by payment-method key");
  }
  const validKeys = new Set<string>(CHECKOUT_PAYMENT_METHODS.map((m) => m.id));
  for (const [key, value] of Object.entries((rawMethods ?? {}) as Record<string, unknown>)) {
    if (!validKeys.has(key)) throw new ApiError(400, "VALIDATION", `Unknown payment method key: ${key}`);
    methods[key] = parseRateInput(value, key);
  }

  let def: PspFeeRate | null = null;
  if (body.default != null) {
    def = parseRateInput(body.default, "default");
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
