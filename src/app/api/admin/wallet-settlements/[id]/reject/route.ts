import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { readBody, reqStr, type Body } from "@/app/api/admin/_helpers";
import { serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { WalletSettlementRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallet-settlements/[id]/reject {note} — close a case
// without credit (RBAC payouts.manage). Note mandatory — a refusal with no
// reason is not an audit trail. Row-locked + CAS on open|submitted.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { note?: unknown };
  const note = reqStr(body, "note", "note (rejection reason)");

  const updated = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "WalletDebtSettlement" WHERE id = ${id} FOR UPDATE`;
    const settlement = await tx.walletDebtSettlement.findUnique({ where: { id } });
    if (!settlement) throw new ApiError(404, "NOT_FOUND", "Settlement case not found");
    if (settlement.status !== "open" && settlement.status !== "submitted") {
      throw new ApiError(409, "NOT_SETTLEABLE", `Settlement case is ${settlement.status}`);
    }
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.settlement_reject",
        entityType: "wallet_debt_settlement",
        entityId: id,
        beforeJson: JSON.stringify({ status: settlement.status }),
        afterJson: JSON.stringify({ status: "rejected", rejectedByEmail: admin.email, note }),
      },
    });
    return tx.walletDebtSettlement.update({
      where: { id },
      data: { status: "rejected" },
    });
  });

  const payload: WalletSettlementRow = serializeSettlementRow(updated);
  return ok(payload);
});
