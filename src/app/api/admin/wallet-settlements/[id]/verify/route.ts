import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { postAdminAdjustment, refreshWalletCache, walletTruth } from "@/lib/ledger";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { notify } from "@/lib/api";
import { readBody, type Body } from "@/app/api/admin/_helpers";
import { serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { AdminWalletRow, AdminWalletSettlementRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallet-settlements/[id]/verify {creditAmountMinor?, note?}
// — verify the seller's transfer proof and CREDIT the wallet (RBAC
// payouts.manage, MFA via the cap). The money-half of the settlement rail.
//
// RULES:
//  • Case must be open or submitted (row-locked + CAS — a rival verify/reject
//    converges to one winner).
//  • Credit amount defaults to the amountDueMinor snapshot and can never
//    EXCEED it (the admin may credit less — e.g. the debt was partially
//    offset by sales in the meantime; more than the debt is a plain
//    adjustment, not a settlement).
//  • Same crash-safe core as every audited money path: wallet row lock →
//    T6 `debt_settlement` credit (reasonCode + wallet ref) → cache refresh →
//    case marked credited + audit, all in ONE transaction. A crash in between
//    leaves the case submitted with zero money moved (re-verifiable).
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { creditAmountMinor?: unknown; note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;

  const result = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "WalletDebtSettlement" WHERE id = ${id} FOR UPDATE`;
    const settlement = await tx.walletDebtSettlement.findUnique({ where: { id } });
    if (!settlement) throw new ApiError(404, "NOT_FOUND", "Settlement case not found");
    if (settlement.status !== "open" && settlement.status !== "submitted") {
      throw new ApiError(409, "NOT_SETTLEABLE", `Settlement case is ${settlement.status}`);
    }

    let creditMinor = settlement.amountDueMinor;
    if (body.creditAmountMinor !== undefined && body.creditAmountMinor !== null && body.creditAmountMinor !== "") {
      const n = typeof body.creditAmountMinor === "number" ? body.creditAmountMinor : Number(body.creditAmountMinor);
      if (!Number.isSafeInteger(n) || n <= 0) throw new ApiError(400, "VALIDATION", "creditAmountMinor must be a positive integer (minor units)");
      creditMinor = n;
    }
    if (creditMinor > settlement.amountDueMinor) {
      throw new ApiError(400, "VALIDATION", `creditAmountMinor (${creditMinor}) cannot exceed the amount due (${settlement.amountDueMinor})`);
    }

    const walletId = settlement.walletId;
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${walletId} FOR UPDATE`;
    const beforeTruth = await walletTruth(walletId, tx);
    const posted = await postAdminAdjustment({
      walletId,
      direction: "credit",
      amountMinor: creditMinor,
      reason: `Debt settlement verified (case ${settlement.id.slice(0, 8)}): transfer ref ${settlement.transferRef ?? "n/a"}${note ? ` — ${note}` : ""}`,
      reasonCode: "debt_settlement",
      refType: "wallet",
      refId: walletId,
      adminEmail: admin.email,
      tx,
    });
    const afterTruth = await refreshWalletCache(walletId, tx);
    // Single update: mark credited AND link the posted T6 — the response
    // payload then carries the real txnId (the case row is the audit anchor).
    const updated = await tx.walletDebtSettlement.update({
      where: { id },
      data: {
        status: "credited",
        creditAmountMinor: creditMinor,
        verifiedById: admin.id,
        verifiedByEmail: admin.email,
        verifiedAt: new Date(),
        txnId: posted.id,
      },
    });
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.settlement_verify",
        entityType: "wallet_debt_settlement",
        entityId: id,
        beforeJson: JSON.stringify({ status: settlement.status, availableMinor: beforeTruth.availableMinor }),
        afterJson: JSON.stringify({
          status: "credited",
          walletId,
          creditMinor,
          amountDueMinor: settlement.amountDueMinor,
          transferRef: settlement.transferRef,
          verifiedByEmail: admin.email,
          note,
          txnId: posted.id,
        }),
      },
    });
    return { settlement: updated, posted, before: beforeTruth, after: afterTruth };
  });

  finintPostCommitHook({ kind: "wallet_adjusted", walletId: result.settlement.walletId });

  const fresh = await db.wallet.findUnique({ where: { id: result.settlement.walletId }, include: { seller: true } });
  await notify({
    event: "wallet.settlement_credited",
    channel: "inapp",
    recipient: fresh?.seller.email ?? "",
    subject: `Your wallet settlement was verified — ${(result.settlement.creditAmountMinor! / 100).toFixed(2)} MYR credited`,
    dedupKey: `settlement_credited:${id}`,
  });

  const payload: AdminWalletSettlementRow = {
    ...serializeSettlementRow(result.settlement),
    wallet: fresh
      ? {
          id: fresh.id,
          sellerId: fresh.sellerId,
          currency: fresh.currency,
          pendingMinor: fresh.pendingMinor,
          availableMinor: fresh.availableMinor,
          reservedMinor: fresh.reservedMinor,
          lifetimeEarnedMinor: fresh.lifetimeEarnedMinor,
          lifetimeCommissionMinor: fresh.lifetimeCommissionMinor,
          createdAt: fresh.createdAt.toISOString(),
          updatedAt: fresh.updatedAt.toISOString(),
          seller: { displayName: fresh.seller.displayName, email: fresh.seller.email },
        } as AdminWalletRow
      : null,
  };
  return ok(payload);
});
