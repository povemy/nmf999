import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { AdminWalletSettlementsData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/wallet-settlements?status=... — the debt-settlement queue
// (RBAC payouts.manage). Feeds Admin → Finance → "Debt settlements".
// Default filter: active cases (open + submitted) — the actionable queue.
// ============================================================================
export const GET = handle(async (req: NextRequest) => {
  await requireCap("payouts.manage");
  const status = new URL(req.url).searchParams.get("status") ?? "active";
  const where =
    status === "all" ? {} : status === "active" ? { status: { in: ["open", "submitted"] } } : { status };
  const rows = await db.walletDebtSettlement.findMany({
    where,
    include: { wallet: { include: { seller: true } } },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const data: AdminWalletSettlementsData = {
    items: rows.map((r) => ({
      ...serializeSettlementRow(r),
      wallet: {
        id: r.wallet.id,
        sellerId: r.wallet.sellerId,
        currency: r.wallet.currency,
        pendingMinor: r.wallet.pendingMinor,
        availableMinor: r.wallet.availableMinor,
        reservedMinor: r.wallet.reservedMinor,
        lifetimeEarnedMinor: r.wallet.lifetimeEarnedMinor,
        lifetimeCommissionMinor: r.wallet.lifetimeCommissionMinor,
        createdAt: r.wallet.createdAt.toISOString(),
        updatedAt: r.wallet.updatedAt.toISOString(),
        seller: { displayName: r.wallet.seller.displayName, email: r.wallet.seller.email },
      },
    })),
  };
  return ok(data);
});
