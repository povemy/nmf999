import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { db } from "@/lib/db";
import { logActivity } from "@/lib/api";
import { readBody, reqStr, type Body } from "@/app/api/admin/_helpers";
import { serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { SellerSettlementSubmitBody, WalletSettlementRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/store/wallet/settlement/[id]/submit {transferRef, note?} — the
// seller's half of the debt-settlement rail: attach the bank-transfer
// reference for the case an admin opened. Own-wallet scoped (404 on any
// other seller's case); CAS on status='open' (a submitted case is awaiting
// verification — resubmission requires admin action). Never moves money —
// the credit happens only in the admin verify route.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const { me } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & SellerSettlementSubmitBody;
  const transferRef = reqStr(body, "transferRef", "transferRef").trim();
  if (transferRef.length < 4 || transferRef.length > 100) {
    throw new ApiError(400, "VALIDATION", "transferRef must be 4–100 characters");
  }
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;

  const updated = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "WalletDebtSettlement" WHERE id = ${id} FOR UPDATE`;
    const settlement = await tx.walletDebtSettlement.findUnique({ where: { id } });
    // Own-wallet scope: sellerId on the case must match the authenticated seller.
    if (!settlement || settlement.sellerId !== me.id) throw new ApiError(404, "NOT_FOUND", "Settlement case not found");
    if (settlement.status !== "open") {
      throw new ApiError(409, "NOT_OPEN", `This case is ${settlement.status} — contact support to update your proof.`);
    }
    return tx.walletDebtSettlement.update({
      where: { id },
      data: { status: "submitted", transferRef, submittedNote: note, submittedAt: new Date() },
    });
  });

  // Activity trail for the admin queue's awareness (no seller-facing noise).
  await logActivity({
    actorType: "seller",
    actorId: me.id,
    action: "wallet.settlement_submitted",
    entityType: "wallet_debt_settlement",
    entityId: id,
    meta: { transferRef, note },
  });

  const payload: WalletSettlementRow = serializeSettlementRow(updated);
  return ok(payload);
});
