// ============================================================================
// SERVER-SIDE helpers for the wallet-adjustment rails (imports db — never
// pulled into client bundles; the pure vocabulary lives in
// lib/wallet-adjustments.ts).
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { isAdjustRefType, type WalletAdjustRefType } from "@/lib/wallet-adjustments";
import type { AdminWalletAdjustRequestRow } from "@/lib/types/api-contract";

/** Serialize a pending/decided request + joined wallet for the queue payloads.
 *  Accepts the Prisma row with `wallet: { include: { seller } }` loaded. */
export function serializeAdjustRequestRow(
  r: {
    id: string; walletId: string; direction: string; amountMinor: number; reason: string; reasonCode: string;
    refType: string | null; refId: string | null; allowNegative: boolean; status: string;
    requestedById: string; requestedByEmail: string; decidedByEmail: string | null;
    decidedAt: Date | null; decisionNote: string | null; txnId: string | null; createdAt: Date;
    wallet: {
      id: string; sellerId: string; currency: string; pendingMinor: number; availableMinor: number;
      reservedMinor: number; lifetimeEarnedMinor: number; lifetimeCommissionMinor: number;
      createdAt: Date; updatedAt: Date; seller: { displayName: string; email: string };
    } | null;
  }
): AdminWalletAdjustRequestRow {
  return {
    id: r.id,
    walletId: r.walletId,
    direction: r.direction as AdminWalletAdjustRequestRow["direction"],
    amountMinor: r.amountMinor,
    reason: r.reason,
    reasonCode: r.reasonCode,
    refType: r.refType,
    refId: r.refId,
    allowNegative: r.allowNegative,
    status: r.status as AdminWalletAdjustRequestRow["status"],
    requestedById: r.requestedById,
    requestedByEmail: r.requestedByEmail,
    decidedByEmail: r.decidedByEmail,
    decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
    decisionNote: r.decisionNote,
    txnId: r.txnId,
    createdAt: r.createdAt.toISOString(),
    wallet: r.wallet
      ? {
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
        }
      : null,
  };
}

/**
 * Validate a structured reference and return the normalized pair. An
 * adjustment may carry at most one case link; when a refType is supplied the
 * refId is mandatory and MUST point at an existing row — a dangling reference
 * is worse than none (it poisons every query built on the trail).
 */
export async function resolveAdjustRef(
  refTypeRaw: unknown,
  refIdRaw: unknown
): Promise<{ refType: WalletAdjustRefType; refId: string } | null> {
  const refType = typeof refTypeRaw === "string" && refTypeRaw.length > 0 ? refTypeRaw : null;
  const refId = typeof refIdRaw === "string" && refIdRaw.trim().length > 0 ? refIdRaw.trim() : null;

  if (!refType) {
    if (refId) throw new ApiError(400, "VALIDATION", "refId requires a refType");
    return null;
  }
  if (!isAdjustRefType(refType)) {
    throw new ApiError(400, "VALIDATION", `refType must be one of: order, dispute, return_request, payout, wallet`);
  }
  if (!refId) throw new ApiError(400, "VALIDATION", `refId is required when refType is ${refType}`);

  let exists = false;
  switch (refType) {
    case "order":
      exists = (await db.order.count({ where: { id: refId } })) > 0;
      break;
    case "dispute":
      exists = (await db.dispute.count({ where: { id: refId } })) > 0;
      break;
    case "return_request":
      exists = (await db.returnRequest.count({ where: { id: refId } })) > 0;
      break;
    case "payout":
      exists = (await db.payout.count({ where: { id: refId } })) > 0;
      break;
    case "wallet":
      exists = (await db.wallet.count({ where: { id: refId } })) > 0;
      break;
  }
  if (!exists) throw new ApiError(400, "VALIDATION", `No ${refType} exists with id ${refId}`);
  return { refType, refId };
}
