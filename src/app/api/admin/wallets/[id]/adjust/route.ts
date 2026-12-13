import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { postAdminAdjustment, refreshWalletCache, walletTruth } from "@/lib/ledger";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { readBody, reqNum, reqStr, type Body } from "@/app/api/admin/_helpers";
import type { AdminWalletAdjustBody, AdminWalletAdjustData, AdminWalletRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallets/[id]/adjust {amountMinor, direction: credit|debit, reason} — T6 (RBAC payouts.manage)
//
// L-04 AUDIT FIX (2026-12-13):
//  1. The posting + wallet row lock + the admin audit log now commit in ONE
//     transaction (the audit used to run after commit — a crash in between
//     left a T6 with no audit trail; a concurrent refund's wallet-truth read
//     could interleave with the unlocked adjustment).
//  2. Idempotency: the client may send an Idempotency-Key header — replays
//     (double-click, retry) return the ORIGINAL transaction instead of
//     posting the adjustment twice (live-confirmed: two concurrent adjusts
//     both posted).
//  3. Validation: safe-integer amounts only, capped at RM 1,000,000 per
//     adjustment (an int-overflow amount used to 500).
//  4. Debit floor: a debit may NOT push the available balance below zero
//     unless the client explicitly passes allowNegative: true (indebtedness
//     corrections are legitimate but must be deliberate).
// ============================================================================
const MAX_ADJUSTMENT_MINOR = 100_000_000; // RM 1,000,000.00

export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & AdminWalletAdjustBody & { allowNegative?: unknown };

  const rawAmount = reqNum(body, "amountMinor", "amountMinor");
  if (!Number.isSafeInteger(rawAmount) || rawAmount <= 0) {
    throw new ApiError(400, "VALIDATION", "amountMinor must be a positive integer (minor units)");
  }
  if (rawAmount > MAX_ADJUSTMENT_MINOR) {
    throw new ApiError(400, "VALIDATION", "amountMinor exceeds the per-adjustment cap (RM 1,000,000.00)");
  }
  const amountMinor = rawAmount;
  const direction = reqStr(body, "direction", "direction");
  if (!["credit", "debit"].includes(direction)) throw new ApiError(400, "VALIDATION", "direction must be credit | debit");
  const reason = reqStr(body, "reason", "reason");
  if (reason.length > 500) throw new ApiError(400, "VALIDATION", "reason is limited to 500 characters");
  const allowNegative = body.allowNegative === true;
  const idempotencyKey = req.headers.get("idempotency-key")?.trim() || null;

  const wallet = await db.wallet.findUnique({ where: { id }, include: { seller: true } });
  if (!wallet) throw new ApiError(404, "NOT_FOUND", "Wallet not found");

  // One transaction: wallet row lock → truth read → floor check → T6 → audit.
  const { txn, before, after } = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${id} FOR UPDATE`;
    const beforeTruth = await walletTruth(id, tx);
    if (direction === "debit" && !allowNegative && beforeTruth.availableMinor - amountMinor < 0) {
      throw new ApiError(
        409,
        "INSUFFICIENT_WALLET",
        `A debit of ${amountMinor} would push the available balance (${beforeTruth.availableMinor}) below zero. Pass allowNegative: true for a deliberate indebtedness correction.`
      );
    }
    const posted = await postAdminAdjustment({
      walletId: id,
      direction: direction as AdminWalletAdjustBody["direction"],
      amountMinor,
      reason,
      adminEmail: admin.email,
      idempotencyKey: idempotencyKey ? `admin_adjust:${id}:${idempotencyKey}` : null,
      tx,
    });
    const afterTruth = await refreshWalletCache(id, tx);
    // Audit trail INSIDE the posting transaction (crash-safe).
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.adjust",
        entityType: "wallet",
        entityId: id,
        beforeJson: JSON.stringify({ pendingMinor: beforeTruth.pendingMinor, availableMinor: beforeTruth.availableMinor, sellerEmail: wallet.seller.email }),
        afterJson: JSON.stringify({ pendingMinor: afterTruth.pendingMinor, availableMinor: afterTruth.availableMinor, direction, amountMinor, reason, txnId: posted.id }),
      },
    });
    return { txn: posted, before: beforeTruth, after: afterTruth };
  });

  const fresh = await db.wallet.findUnique({ where: { id } });

  // FININT event tripwire (§6): T6 committed — the watchdog independently
  // re-verifies wallet↔ledger agreement + negative-balance justification on
  // the next debounced scan. Pure memory; never breaks the committed path.
  finintPostCommitHook({ kind: "wallet_adjusted", walletId: id });

  const walletPayload: AdminWalletRow | null = fresh
    ? { ...fresh, createdAt: fresh.createdAt.toISOString(), updatedAt: fresh.updatedAt.toISOString() }
    : null;
  // Contract types `wallet` as AdminWalletRow (non-null); findUnique can return
  // null in theory — cast at the serialization boundary keeps behavior identical.
  const payload = { wallet: walletPayload, txnId: txn.id, before, after } as AdminWalletAdjustData;
  return ok(payload);
});
