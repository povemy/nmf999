import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { ACCOUNTS } from "@/lib/ledger";
import { getActivePlatformFeeConfig, platformFeePhrase } from "@/lib/platform-fee";

// ============================================================================
// GET /api/admin/pricing/revenue-summary (requireAdmin)
// Pricing-health reporting (2026-12-05 refactor): platform fee revenue vs PSP
// processing expenses vs net platform transaction contribution, plus campaign
// discounts and pricing-version attribution. Sources: the double-entry ledger
// (PLATFORM:REVENUE_COMMISSION vs PLATFORM:PSP_PASS_THROUGH — NEVER merged)
// and Order pricing-trace columns.
// ============================================================================

export const GET = handle(async (req: NextRequest) => {
  await requireAdmin();
  const url = new URL(req.url);
  const days = Math.min(730, Math.max(7, Number(url.searchParams.get("days") ?? 90) || 90));
  const periodTo = new Date();
  const periodFrom = new Date(periodTo.getTime() - days * 86_400_000);

  const [commissionLines, pspLines, campaignAgg, versionAgg, activeConfig] = await Promise.all([
    db.ledgerLine.findMany({
      where: { accountCode: ACCOUNTS.revenueCommission(), txn: { occurredAt: { gte: periodFrom, lte: periodTo } } },
      select: { direction: true, amountMinor: true, txn: { select: { txnType: true } } },
    }),
    db.ledgerLine.findMany({
      where: { accountCode: ACCOUNTS.pspPassThrough(), txn: { occurredAt: { gte: periodFrom, lte: periodTo } } },
      select: { direction: true, amountMinor: true, txn: { select: { txnType: true } } },
    }),
    db.order.aggregate({ where: { paidAt: { gte: periodFrom } }, _sum: { campaignSavingsMinor: true } }),
    db.order.groupBy({
      by: ["feeConfigVersion"],
      where: { paidAt: { gte: periodFrom }, feeConfigVersion: { not: null } },
      _count: { _all: true },
      _sum: { subtotalMinor: true },
    }),
    getActivePlatformFeeConfig(),
  ]);

  let platformFeeRevenueMinor = 0; // gross fee credits at T1
  let feeReversalsMinor = 0; // T5 refund reversals
  for (const l of commissionLines) {
    if (l.direction === "credit" && l.txn.txnType === "order_paid") platformFeeRevenueMinor += l.amountMinor;
    else if (l.direction === "debit" && l.txn.txnType === "refund") feeReversalsMinor += l.amountMinor;
  }
  let pspChargesBookedMinor = 0; // seller-borne charges (T1 + T8)
  for (const l of pspLines) {
    if (l.direction === "credit") pspChargesBookedMinor += l.amountMinor;
  }
  const netPlatformFeeMinor = platformFeeRevenueMinor - feeReversalsMinor;

  return ok({
    days,
    periodFrom: periodFrom.toISOString(),
    periodTo: periodTo.toISOString(),
    activeConfig: activeConfig
      ? { version: activeConfig.version, name: activeConfig.name, phrase: platformFeePhrase(activeConfig), minFeeMinor: activeConfig.minFeeMinor, stages: activeConfig.stages }
      : null,
    summary: {
      platformFeeRevenueMinor, // NOMOFEE platform fee revenue (net of reversals)
      feeReversalsMinor,
      netPlatformFeeMinor,
      pspChargesBookedMinor, // PSP processing expenses passed through to sellers — separate line, NEVER platform revenue
      netTransactionContributionMinor: netPlatformFeeMinor, // platform contribution from transaction fees (PSP costs are seller-borne pass-through)
      campaignDiscountsMinor: campaignAgg._sum.campaignSavingsMinor ?? 0, // promotional platform-fee waivers granted
    },
    // PSP pass-through note: PLATFORM:PSP_PASS_THROUGH balances are seller-borne
    // costs, not platform expenses — displayed separately by design.
    pspSeparationNote:
      "PSP processing charges are seller-borne pass-through booked to PLATFORM:PSP_PASS_THROUGH. They are NOT platform revenue and NOT platform expense; platform fee revenue is reported exclusively from PLATFORM:REVENUE_COMMISSION.",
    ordersByFeeVersion: versionAgg.map((v) => ({
      version: v.feeConfigVersion,
      orderCount: v._count._all,
      subtotalMinor: v._sum.subtotalMinor ?? 0,
    })),
  });
});
