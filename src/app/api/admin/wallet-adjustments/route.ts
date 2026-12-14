import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { serializeAdjustRequestRow } from "@/lib/wallet-adjustments-server";
import type { AdminWalletAdjustmentsData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/wallet-adjustments?status=pending — the maker-checker queue
// (RBAC payouts.manage, MFA-enforced via the cap). Feeds Admin → Finance →
// "Adjustment approvals". Status filter: pending | approved | rejected |
// cancelled | all (default pending — the actionable queue).
// ============================================================================
export const GET = handle(async (req: NextRequest) => {
  await requireCap("payouts.manage");
  const status = new URL(req.url).searchParams.get("status") ?? "pending";
  const where = status === "all" ? {} : { status };
  const rows = await db.walletAdjustmentRequest.findMany({
    where,
    include: { wallet: { include: { seller: true } } },
    orderBy: { createdAt: "desc" },
    take: 100,
  });
  const data: AdminWalletAdjustmentsData = { items: rows.map((r) => serializeAdjustRequestRow(r)) };
  return ok(data);
});
