import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { postAdminAdjustment, refreshWalletCache, walletTruth } from "@/lib/ledger";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { readBody, type Body } from "@/app/api/admin/_helpers";
import type {
  AdminWalletAdjustApproveData,
  AdminWalletRow,
} from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallet-adjustments/[id]/approve {note?} — the CHECKER half
// of dual control (RBAC payouts.manage → MFA enforced).
//
// DUAL-CONTROL INVARIANTS (2026-12-14 gap hardening):
//  • The approver MUST be a DIFFERENT AdminUser than the requester
//    (409 SELF_APPROVAL) — one compromised finance account cannot both
//    request and mint the money.
//  • The request row is locked FOR UPDATE and CAS'd on status='pending' —
//    double-approve and approve-vs-reject races converge to one winner.
//  • The SAME posting core as the single-step path runs INSIDE the approve
//    transaction: wallet row lock → truth read → debit floor (respecting the
//    request's allowNegative) → T6 with the request's reasonCode/refType/
//    refId → wallet cache refresh → audit. Money and decision commit
//    atomically; a crash in between leaves the request pending (re-approvable)
//    with zero money moved.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;

  const result = await db.$transaction(async (tx) => {
    // Lock the request row — serialize rival approve/reject/cancel attempts.
    const reqRows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "WalletAdjustmentRequest" WHERE id = ${id} FOR UPDATE`;
    if (reqRows.length === 0) throw new ApiError(404, "NOT_FOUND", "Adjustment request not found");
    const request = await tx.walletAdjustmentRequest.findUnique({
      where: { id },
      include: { wallet: { include: { seller: true } } },
    });
    if (!request) throw new ApiError(404, "NOT_FOUND", "Adjustment request not found");
    if (request.status !== "pending") {
      throw new ApiError(409, "NOT_PENDING", `Request is already ${request.status}`);
    }
    // THE dual-control rule: the approver cannot be the requester.
    if (request.requestedById === admin.id) {
      throw new ApiError(409, "SELF_APPROVAL", "Dual control: the approver must be a different admin than the requester.");
    }

    // Wallet row lock → truth → floor → T6 → audit (same core as single-step).
    const walletId = request.walletId;
    await tx.$queryRaw`SELECT id FROM "Wallet" WHERE id = ${walletId} FOR UPDATE`;
    const beforeTruth = await walletTruth(walletId, tx);
    if (request.direction === "debit" && !request.allowNegative && beforeTruth.availableMinor - request.amountMinor < 0) {
      throw new ApiError(
        409,
        "INSUFFICIENT_WALLET",
        `A debit of ${request.amountMinor} would push the available balance (${beforeTruth.availableMinor}) below zero. Reject the request or have the requester re-file with allowNegative.`
      );
    }
    const posted = await postAdminAdjustment({
      walletId,
      direction: request.direction as "credit" | "debit",
      amountMinor: request.amountMinor,
      reason: request.reason,
      reasonCode: request.reasonCode,
      refType: request.refType,
      refId: request.refId,
      adminEmail: admin.email,
      tx,
    });
    const afterTruth = await refreshWalletCache(walletId, tx);
    await tx.walletAdjustmentRequest.update({
      where: { id },
      data: {
        status: "approved",
        decidedById: admin.id,
        decidedByEmail: admin.email,
        decidedAt: new Date(),
        decisionNote: note,
        txnId: posted.id,
      },
    });
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.adjust_approve",
        entityType: "wallet_adjustment_request",
        entityId: id,
        beforeJson: JSON.stringify({ status: "pending", requestedByEmail: request.requestedByEmail }),
        afterJson: JSON.stringify({
          status: "approved",
          walletId,
          direction: request.direction,
          amountMinor: request.amountMinor,
          reason: request.reason,
          reasonCode: request.reasonCode,
          refType: request.refType,
          refId: request.refId,
          requestedByEmail: request.requestedByEmail,
          approvedByEmail: admin.email,
          note,
          txnId: posted.id,
        }),
      },
    });
    return { request, posted, before: beforeTruth, after: afterTruth };
  });

  // FININT tripwire: T6 committed via the checker path.
  finintPostCommitHook({ kind: "wallet_adjusted", walletId: result.request.walletId });

  const fresh = await db.wallet.findUnique({ where: { id: result.request.walletId } });
  const walletPayload: AdminWalletRow | null = fresh
    ? { ...fresh, createdAt: fresh.createdAt.toISOString(), updatedAt: fresh.updatedAt.toISOString() }
    : null;
  const payload = {
    requestId: id,
    wallet: walletPayload,
    txnId: result.posted.id,
    before: result.before,
    after: result.after,
    reasonCode: result.request.reasonCode,
    refType: result.request.refType,
    refId: result.request.refId,
  } as AdminWalletAdjustApproveData;
  return ok(payload);
});
