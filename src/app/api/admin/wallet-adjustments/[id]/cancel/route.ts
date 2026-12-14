import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { readBody, type Body } from "@/app/api/admin/_helpers";
import { serializeAdjustRequestRow } from "@/lib/wallet-adjustments-server";
import type { AdminWalletAdjustRequestRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/wallet-adjustments/[id]/cancel {note?} — the REQUESTER
// withdraws their own pending request without moving money (RBAC
// payouts.manage). Only the requester may cancel (403 otherwise — a checker
// uses /reject); row-locked + CAS'd on status='pending'. Money never moved on
// the request, so cancellation is a pure state flip + audit row.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = (await readBody(req)) as Body & { note?: unknown };
  const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : null;

  const updated = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "WalletAdjustmentRequest" WHERE id = ${id} FOR UPDATE`;
    const request = await tx.walletAdjustmentRequest.findUnique({ where: { id } });
    if (!request) throw new ApiError(404, "NOT_FOUND", "Adjustment request not found");
    if (request.status !== "pending") throw new ApiError(409, "NOT_PENDING", `Request is already ${request.status}`);
    if (request.requestedById !== admin.id) {
      throw new ApiError(403, "FORBIDDEN", "Only the requesting admin can cancel this request — checkers use /reject.");
    }
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "wallet.adjust_cancel",
        entityType: "wallet_adjustment_request",
        entityId: id,
        beforeJson: JSON.stringify({ status: "pending" }),
        afterJson: JSON.stringify({ status: "cancelled", walletId: request.walletId, amountMinor: request.amountMinor, cancelledByEmail: admin.email, note }),
      },
    });
    return tx.walletAdjustmentRequest.update({
      where: { id },
      data: { status: "cancelled", decidedById: admin.id, decidedByEmail: admin.email, decidedAt: new Date(), decisionNote: note },
      include: { wallet: { include: { seller: true } } },
    });
  });

  const payload: AdminWalletAdjustRequestRow = serializeAdjustRequestRow(updated);
  return ok(payload);
});
