// ============================================================================
// SERVER helpers for the debt-settlement rail (db imports — server only).
// ============================================================================

import { db } from "@/lib/db";
import type { WalletSettlementRow } from "@/lib/types/api-contract";

/** Serialize a WalletDebtSettlement row (dates → ISO strings). */
export function serializeSettlementRow(r: {
  id: string; walletId: string; amountDueMinor: number; status: string;
  note: string | null; transferRef: string | null; submittedAt: Date | null;
  creditAmountMinor: number | null; verifiedByEmail: string | null; verifiedAt: Date | null;
  txnId: string | null; createdAt: Date;
}): WalletSettlementRow {
  return {
    id: r.id,
    walletId: r.walletId,
    amountDueMinor: r.amountDueMinor,
    status: r.status as WalletSettlementRow["status"],
    note: r.note,
    transferRef: r.transferRef,
    submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
    creditAmountMinor: r.creditAmountMinor,
    verifiedByEmail: r.verifiedByEmail,
    verifiedAt: r.verifiedAt ? r.verifiedAt.toISOString() : null,
    txnId: r.txnId,
    createdAt: r.createdAt.toISOString(),
  };
}

/** The one ACTIVE settlement case for a wallet (open or submitted), or null. */
export async function activeSettlementFor(walletId: string) {
  return db.walletDebtSettlement.findFirst({
    where: { walletId, status: { in: ["open", "submitted"] } },
    orderBy: { createdAt: "desc" },
  });
}
