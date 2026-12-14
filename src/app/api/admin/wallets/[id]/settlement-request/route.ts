import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { walletTruth } from "@/lib/ledger";
import { notify } from "@/lib/api";
import { readBody, type Body } from "@/app/api/admin/_helpers";
import { serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { WalletSettlementRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallets/[id]/settlement-request {note?} — open a seller
// debt-settlement case (RBAC payouts.manage, MFA via the cap).
//
// The Shopee "CS validation link" equivalent (2026-12-14 gap hardening):
// only openable while the seller's LEDGER-TRUTH available balance is negative
// (409 NO_DEBT otherwise) and at most one ACTIVE case per wallet
// (409 SETTLEMENT_EXISTS). amountDueMinor snapshots |available| at open time —
// the ceiling for the later verification credit. Opening a case never moves
// money; it invites the seller to submit a transfer reference (seller route)
// which a finance admin then verifies + credits (T6 debt_settlement).
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;

  const wallet = await db.wallet.findUnique({ where: { id }, include: { seller: true } });
  if (!wallet) throw new ApiError(404, "NOT_FOUND", "Wallet not found");

  const created = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${id} FOR UPDATE`;
    const truth = await walletTruth(id, tx);
    if (truth.availableMinor >= 0) {
      throw new ApiError(409, "NO_DEBT", `Available balance is ${truth.availableMinor} — settlement cases open only on negative balances.`);
    }
    const active = await tx.walletDebtSettlement.count({
      where: { walletId: id, status: { in: ["open", "submitted"] } },
    });
    if (active > 0) {
      throw new ApiError(409, "SETTLEMENT_EXISTS", "An active settlement case already exists for this wallet.");
    }
    const row = await tx.walletDebtSettlement.create({
      data: {
        walletId: id,
        sellerId: wallet.sellerId,
        amountDueMinor: Math.abs(truth.availableMinor),
        openedById: admin.id,
        openedByEmail: admin.email,
        note,
      },
    });
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.settlement_open",
        entityType: "wallet_debt_settlement",
        entityId: row.id,
        beforeJson: JSON.stringify({ availableMinor: truth.availableMinor }),
        afterJson: JSON.stringify({ settlementId: row.id, walletId: id, amountDueMinor: row.amountDueMinor, openedByEmail: admin.email, note }),
      },
    });
    return row;
  });

  // Seller bell (NotificationLog inapp) — best-effort record, never blocks.
  await notify({
    event: "wallet.settlement_opened",
    channel: "inapp",
    recipient: wallet.seller.email,
    subject: `Action needed: settle your negative wallet balance (${(created.amountDueMinor / 100).toFixed(2)} MYR)`,
    dedupKey: `settlement_open:${created.id}`,
  });

  const payload: WalletSettlementRow = serializeSettlementRow(created);
  return ok(payload);
});
