import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAnyCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { reserveRemaining } from "@/lib/shipping-reserve";
import { shippingChargeProvider, shippingShortfallBearer, shippingUnusedPolicy } from "@/lib/shipping-cost";
import type {
  AdminShippingReserveAgingBucket,
  AdminShippingReserveData,
  AdminShippingReserveItemRow,
  AdminShippingReserveSellerRow,
} from "@/lib/types/api-contract";

// GET /api/admin/shipping-reserve?filter=open|closed|all
// Shipping Reserve dashboard aggregate (three-way buyer payment allocation
// console). READ-ONLY. Cap-tiered like every money/PII surface in this
// family (mirrors /api/admin/ledger/transactions — the 3-stage audit R1-B6
// tiering): ops/finance/superadmin + capped roles pass, moderator blocked.
export const GET = handle(async (req: NextRequest) => {
  await requireAnyCap("refunds.manage", "disputes.manage", "payouts.manage", "commission.manage", "affiliate.finance");
  const url = new URL(req.url);
  const filter = url.searchParams.get("filter") ?? "open";
  const openFilter = filter === "closed" ? false : filter === "all" ? null : true;

  // ------------------------------------------------------------------ 1) summary
  // Reserve rows are the queryable projection of the (immutable) ledger —
  // bounded by the paid-with-shipping order count, aggregated in one pass.
  const rows = await db.shippingReserve.findMany({
    select: {
      walletId: true,
      allocatedMinor: true,
      consumedMinor: true,
      refundedMinor: true,
      releasedMinor: true,
      shortfallMinor: true,
      status: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  });
  const now = Date.now();
  let totalAllocatedMinor = 0;
  let consumedMinor = 0;
  let refundedMinor = 0;
  let releasedMinor = 0;
  let shortfallMinor = 0;
  let availableMinor = 0;
  let openCount = 0;
  let closedCount = 0;
  let reservedCount = 0;
  let partiallyConsumedCount = 0;
  let oldestOpenDays: number | null = null;
  const agingAcc: Record<"d0_7" | "d8_30" | "d31_90" | "d90p", { count: number; amountMinor: number }> = {
    d0_7: { count: 0, amountMinor: 0 },
    d8_30: { count: 0, amountMinor: 0 },
    d31_90: { count: 0, amountMinor: 0 },
    d90p: { count: 0, amountMinor: 0 },
  };
  for (const r of rows) {
    totalAllocatedMinor += r.allocatedMinor;
    consumedMinor += r.consumedMinor;
    refundedMinor += r.refundedMinor;
    releasedMinor += r.releasedMinor;
    shortfallMinor += r.shortfallMinor;
    const remaining = reserveRemaining(r);
    const closed = r.status === "closed" || remaining === 0;
    if (closed) {
      closedCount += 1;
      continue;
    }
    openCount += 1;
    if (r.status === "partially_consumed") partiallyConsumedCount += 1;
    else reservedCount += 1;
    availableMinor += remaining;
    const ageDays = Math.floor((now - r.createdAt.getTime()) / 86_400_000);
    if (oldestOpenDays == null || ageDays > oldestOpenDays) oldestOpenDays = ageDays;
    const bucket: "d0_7" | "d8_30" | "d31_90" | "d90p" = ageDays <= 7 ? "d0_7" : ageDays <= 30 ? "d8_30" : ageDays <= 90 ? "d31_90" : "d90p";
    agingAcc[bucket].count += 1;
    agingAcc[bucket].amountMinor += remaining;
  }
  const aging: AdminShippingReserveAgingBucket[] = [
    { key: "d0_7", label: "0–7 days", ...agingAcc.d0_7 },
    { key: "d8_30", label: "8–30 days", ...agingAcc.d8_30 },
    { key: "d31_90", label: "31–90 days", ...agingAcc.d31_90 },
    { key: "d90p", label: "90+ days", ...agingAcc.d90p },
  ];

  // ------------------------------------------- 2) ledger truth (the three accounts)
  // CR − DR per account straight off LedgerLine — the independent truth the
  // projection above is reconciled against (same equation the finint
  // watchdog re-derives per order: allocated − consumed − refunded).
  const accountCodes = ["PLATFORM:SHIPPING_RESERVE", "PLATFORM:SHIPPING_CLEARING", "PLATFORM:EP_PREPAID"];
  const grouped = await db.ledgerLine.groupBy({
    by: ["accountCode", "direction"],
    where: { accountCode: { in: accountCodes } },
    _sum: { amountMinor: true },
  });
  const accountBalance = (code: string): number =>
    grouped
      .filter((g) => g.accountCode === code)
      .reduce((s, g) => s + (g.direction === "credit" ? g._sum.amountMinor ?? 0 : -(g._sum.amountMinor ?? 0)), 0);
  const ledgerBalanceMinor = accountBalance("PLATFORM:SHIPPING_RESERVE");

  // --------------------------------------- 3) per-seller shipping P&L (Option A)
  // ZERO ledger change — pure read aggregation. Money truth straight off the
  // journal: T-EP2 credits to SELLER:{id}:PAYABLE (unused shipping returned)
  // and T-EP3 seller-borne debits (shortfall collected). Platform-borne
  // shortfalls debit REVENUE_ADJUST and platform-retained surpluses credit
  // REVENUE_ADJUST — neither carries a walletId, so they are structurally
  // excluded here: this panel shows only money that touched a seller.
  const [ep2Grouped, ep3Grouped] = await Promise.all([
    db.ledgerLine.groupBy({
      by: ["walletId", "direction"],
      where: { txn: { txnType: "shipping_diff_return" }, walletId: { not: null } },
      _sum: { amountMinor: true },
      _count: { _all: true },
    }),
    db.ledgerLine.groupBy({
      by: ["walletId", "direction"],
      where: { txn: { txnType: "shipping_shortfall" }, walletId: { not: null } },
      _sum: { amountMinor: true },
      _count: { _all: true },
    }),
  ]);
  const creditedByWallet = new Map<string, { sum: number; events: number }>();
  for (const g of ep2Grouped) {
    if (!g.walletId) continue;
    // direction guard: the payable line is the CREDIT (robust even if a
    // future recipe adds a wallet-tagged debit leg).
    if (g.direction !== "credit") continue;
    const acc = creditedByWallet.get(g.walletId) ?? { sum: 0, events: 0 };
    acc.sum += g._sum.amountMinor ?? 0;
    acc.events += g._count._all;
    creditedByWallet.set(g.walletId, acc);
  }
  const borneByWallet = new Map<string, { sum: number; events: number }>();
  for (const g of ep3Grouped) {
    if (!g.walletId || g.direction !== "debit") continue;
    const acc = borneByWallet.get(g.walletId) ?? { sum: 0, events: 0 };
    acc.sum += g._sum.amountMinor ?? 0;
    acc.events += g._count._all;
    borneByWallet.set(g.walletId, acc);
  }
  // Reserve state per wallet: orders captured, buffer released, held now.
  const reserveByWallet = new Map<string, { orders: number; held: number; released: number }>();
  for (const r of rows) {
    const acc = reserveByWallet.get(r.walletId) ?? { orders: 0, held: 0, released: 0 };
    acc.orders += 1;
    acc.released += r.releasedMinor;
    const rem = reserveRemaining(r);
    if (r.status !== "closed" && rem > 0) acc.held += rem;
    reserveByWallet.set(r.walletId, acc);
  }
  // Union the three maps: legacy sellers (pre-cutover orders) can carry
  // ledger credits/debits with ZERO reserve rows — they must still appear.
  const walletIds = new Set<string>([...reserveByWallet.keys(), ...creditedByWallet.keys(), ...borneByWallet.keys()]);
  const wallets = walletIds.size
    ? await db.wallet.findMany({
        where: { id: { in: [...walletIds] } },
        select: { id: true, seller: { select: { displayName: true, email: true } } },
      })
    : [];
  const identityByWallet = new Map(wallets.map((w) => [w.id, { name: w.seller?.displayName ?? null, email: w.seller?.email ?? null }]));
  const sellerRows: AdminShippingReserveSellerRow[] = [...walletIds].map((walletId) => {
    const credited = creditedByWallet.get(walletId) ?? { sum: 0, events: 0 };
    const borne = borneByWallet.get(walletId) ?? { sum: 0, events: 0 };
    const state = reserveByWallet.get(walletId) ?? { orders: 0, held: 0, released: 0 };
    const identity = identityByWallet.get(walletId);
    return {
      walletId,
      sellerName: identity?.name ?? null,
      sellerEmail: identity?.email ?? null,
      ordersWithShipping: state.orders,
      currentlyHeldMinor: state.held,
      releasedMinor: state.released,
      unusedCreditedMinor: credited.sum,
      unusedCreditEvents: credited.events,
      shortfallBorneMinor: borne.sum,
      shortfallEvents: borne.events,
      netShippingPnlMinor: credited.sum - borne.sum,
    };
  });
  // Shortfall-first ordering (the risk view): sellers bearing shortfalls
  // surface first, then biggest beneficiaries, then most active.
  sellerRows.sort(
    (a, b) =>
      b.shortfallBorneMinor - a.shortfallBorneMinor ||
      b.unusedCreditedMinor - a.unusedCreditedMinor ||
      b.ordersWithShipping - a.ordersWithShipping ||
      a.walletId.localeCompare(b.walletId)
  );
  sellerRows.splice(100);

  // ------------------------------------------------- 4) items (filter + identity)
  const items = await db.shippingReserve.findMany({
    where: openFilter === null ? {} : openFilter ? { status: { not: "closed" } } : { status: "closed" },
    orderBy: { createdAt: "desc" },
    take: 100,
    include: {
      order: {
        select: {
          status: true,
          store: { select: { name: true, seller: { select: { displayName: true } } } },
        },
      },
    },
  });
  const itemRows: AdminShippingReserveItemRow[] = items.map((r) => ({
    id: r.id,
    orderId: r.orderId,
    orderNumber: r.orderNumber,
    orderStatus: r.order.status,
    sellerName: r.order.store?.seller?.displayName ?? null,
    storeName: r.order.store?.name ?? null,
    allocatedMinor: r.allocatedMinor,
    consumedMinor: r.consumedMinor,
    refundedMinor: r.refundedMinor,
    releasedMinor: r.releasedMinor,
    shortfallMinor: r.shortfallMinor,
    remainingMinor: reserveRemaining(r),
    status: r.status,
    provider: r.provider,
    paymentGroupRef: r.paymentGroupRef,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));

  // ------------------------------------------------ 5) courier pipeline + policies
  const [statusCountsRaw, pendingReconciliation, shipmentsTotal, chargeProvider, unusedPolicy, shortfallBearer] = await Promise.all([
    db.shipment.groupBy({ by: ["status"], _count: { _all: true } }),
    db.shipment.count({ where: { quotedShippingMinor: { not: null }, reconciledAt: null } }),
    db.shipment.count(),
    shippingChargeProvider(),
    shippingUnusedPolicy(),
    shippingShortfallBearer(),
  ]);

  const payload: AdminShippingReserveData = {
    summary: {
      totalAllocatedMinor,
      availableMinor,
      consumedMinor,
      refundedMinor,
      releasedMinor,
      shortfallMinor,
      openCount,
      closedCount,
      reservedCount,
      partiallyConsumedCount,
      oldestOpenDays,
    },
    ledgerBalanceMinor,
    projectionBalanceMinor: availableMinor,
    reconciled: ledgerBalanceMinor === availableMinor,
    clearingBalanceMinor: accountBalance("PLATFORM:SHIPPING_CLEARING"),
    prepaidBalanceMinor: accountBalance("PLATFORM:EP_PREPAID"),
    aging,
    items: itemRows,
    sellers: sellerRows,
    policy: { chargeProvider, unusedPolicy, shortfallBearer },
    shipments: {
      statusCounts: statusCountsRaw
        .map((s) => ({ status: s.status, count: s._count._all }))
        .sort((a, b) => b.count - a.count),
      pendingReconciliation,
      total: shipmentsTotal,
    },
    generatedAt: new Date().toISOString(),
  };
  return ok(payload);
});
