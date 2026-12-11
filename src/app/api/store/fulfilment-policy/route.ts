import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { loadFulfilmentPolicyConfig } from "@/lib/fulfilment-policy";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/store/fulfilment-policy — the seller-facing fulfilment commitment
// surface (2026-12-12 build): the exact deadline value the §1 confirmation
// dialog renders, straight from the platform settings. The dialog copy itself
// is EXACTLY the owner's text (owner decision Q4 — no additions, no
// omissions); only the deadline VALUE is settings-driven.
// ============================================================================

export const GET = handle(async () => {
  await requireActiveSellerStore();
  const cfg = await loadFulfilmentPolicyConfig();
  return ok({
    deadlineWorkingDays: cfg.deadlineWorkingDays,
    cancelGraceHours: cfg.cancelGraceHours,
    watchdogStallDays: cfg.watchdogStallDays,
    holidayDates: cfg.holidayDates,
  });
});
