import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { db } from "@/lib/db";
import { activeSettlementFor, serializeSettlementRow } from "@/lib/wallet-settlements-server";
import type { SellerSettlementData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/store/wallet/settlement — the seller's ACTIVE settlement case
// (open or submitted), or null when the wallet is clear. Scoped by the
// authenticated seller's own wallet — never by a client-supplied id.
// ============================================================================
export const GET = handle(async () => {
  const { me } = await requireActiveSellerStore();
  const wallet = await db.wallet.findUnique({ where: { sellerId: me.id } });
  if (!wallet) throw new ApiError(404, "NOT_FOUND", "Wallet not found");
  const active = await activeSettlementFor(wallet.id);
  const payload: SellerSettlementData = {
    settlement: active ? serializeSettlementRow(active) : null,
  };
  return ok(payload);
});
