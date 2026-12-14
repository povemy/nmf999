import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { readBody, reqStr, type Body } from "@/app/api/admin/_helpers";
import { serializeAdjustRequestRow } from "@/lib/wallet-adjustments-server";
import type { AdminWalletAdjustRequestRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallet-adjustments/[id]/reject {note} — decline a pending
// request WITHOUT moving money (RBAC payouts.manage). The checker must be a
// DIFFERENT admin than the requester (same dual-control rule as approve);
// the requester withdraws their own request via /cancel instead. The note is
// mandatory — a refusal with no reason is not an audit trail. Row-locked +
// CAS'd on status='pending' so approve-vs-reject races converge.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { note?: unknown };
  const note = reqStr(body, "note", "note (rejection reason)");

  const updated = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "WalletAdjustmentRequest" WHERE id = ${id} FOR UPDATE`;
    const request = await tx.walletAdjustmentRequest.findUnique({ where: { id } });
    if (!request) throw new ApiError(404, "NOT_FOUND", "Adjustment request not found");
    if (request.status !== "pending") throw new ApiError(409, "NOT_PENDING", `Request is already ${request.status}`);
    if (request.requestedById === admin.id) {
      throw new ApiError(409, "SELF_APPROVAL", "Dual control: use /cancel to withdraw your own request — rejection is the checker's decision.");
    }
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.adjust_reject",
        entityType: "wallet_adjustment_request",
        entityId: id,
        beforeJson: JSON.stringify({ status: "pending", requestedByEmail: request.requestedByEmail }),
        afterJson: JSON.stringify({
          status: "rejected",
          walletId: request.walletId,
          direction: request.direction,
          amountMinor: request.amountMinor,
          reason: request.reason,
          reasonCode: request.reasonCode,
          requestedByEmail: request.requestedByEmail,
          rejectedByEmail: admin.email,
          note,
        }),
      },
    });
    return tx.walletAdjustmentRequest.update({
      where: { id },
      data: { status: "rejected", decidedById: admin.id, decidedByEmail: admin.email, decidedAt: new Date(), decisionNote: note },
      include: { wallet: { include: { seller: true } } },
    });
  });

  const payload: AdminWalletAdjustRequestRow = serializeAdjustRequestRow(updated);
  return ok(payload);
});
