import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody, reqNum, str } from "@/app/api/admin/_helpers";
import { postPspCharge, walletTruth } from "@/lib/ledger";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { allocateProportionally } from "@/lib/money";
import { toJson } from "@/lib/json";

// ============================================================================
// POST /api/admin/orders/[id]/psp-charge (payouts.manage + MFA)
// Record the ACTUAL PSP processing charge for a PAID seller order when the
// provider reports fees at settlement (not with the payment webhook). Posts
// the T8 true-up (DR SELLER:PAYABLE / CR PLATFORM:PSP_PASS_THROUGH — seller-
// borne, separate from platform fee revenue), freezes Order.pspFeeMinor and
// allocates it across order items for reporting. Idempotent per order unless
// `correct: true` is passed (a second, audited correction posting).
// ============================================================================

export const POST = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("payouts.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  const pspFeeMinor = Math.round(reqNum(body, "pspFeeMinor"));
  if (pspFeeMinor <= 0 || pspFeeMinor > 1_000_000) throw new ApiError(400, "VALIDATION", "pspFeeMinor must be RM0.01–RM10,000");
  const note = str(body, "note");
  const correct = body.correct === true;

  const order = await db.order.findUnique({
    where: { id },
    include: { items: { select: { id: true, lineSubtotalMinor: true } }, store: { include: { seller: { include: { wallet: true } } } } },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");
  if (!order.paidAt) throw new ApiError(409, "NOT_PAID", "PSP charges can only be recorded for paid orders");
  const wallet = order.store?.seller?.wallet;
  if (!wallet) throw new ApiError(409, "NO_WALLET", "Seller wallet not found");
  if (order.pspFeeMinor > 0 && !correct) {
    throw new ApiError(409, "ALREADY_RECORDED", `This order already has a PSP charge of ${order.pspFeeMinor} recorded — pass correct:true to post an additional correction`);
  }

  // T8 ledger posting (idempotent per order+sequence) + the order freeze in
  // ONE transaction (L-05 fix: the posting and the freeze used to be separate
  // transactions — a crash in between made the retry compute the next
  // sequence and post a SECOND seller debit for one charge; a concurrent
  // correct:true race incremented Order.pspFeeMinor twice for one posting).
  const result = await db.$transaction(async (tx) => {
    const existingCount = await tx.ledgerTransaction.count({ where: { txnType: "psp_charge", refType: "order", refId: order.id } });
    const sequence = existingCount + 1;
    const txn = await postPspCharge({
      orderId: order.id,
      orderNumber: order.orderNumber,
      walletId: wallet.id,
      pspFeeMinor,
      sequence,
      note,
      tx,
    });
    // Freeze the order record + per-item allocation (reporting truth; the
    // LEDGER remains the financial source of truth). Allocation proportional
    // to line subtotal, remainder to the largest line.
    const weights = order.items.map((it) => it.lineSubtotalMinor);
    const alloc = weights.some((w) => w > 0) ? allocateProportionally(pspFeeMinor, weights) : order.items.map(() => 0);
    const prevFee = order.pspFeeMinor;
    await tx.order.update({
      where: { id: order.id },
      data: {
        pspFeeMinor: { increment: pspFeeMinor },
        pspFeeNote: note ?? (prevFee > 0 ? `correction (+${pspFeeMinor}); previous ${prevFee}` : "admin reconciliation"),
        pspFeeRecordedAt: new Date(),
      },
    });
    for (let i = 0; i < order.items.length; i++) {
      await tx.orderItem.update({ where: { id: order.items[i].id }, data: { pspFeeMinor: { increment: alloc[i] } } });
    }
    if (order.paymentGroupId) {
      await tx.paymentGroup.update({
        where: { id: order.paymentGroupId },
        data: { pspFeeMinor: { increment: pspFeeMinor }, pspFeeSource: "admin_reconciliation" },
      });
    }
    await tx.adminAuditLog.create({
      data: {
        adminId: admin.id,
        adminEmail: admin.email,
        action: "order.psp_charge.record",
        entityType: "order",
        entityId: order.id,
        beforeJson: JSON.stringify({ pspFeeMinor: prevFee }),
        afterJson: JSON.stringify({ pspFeeMinor: prevFee + pspFeeMinor, txnId: txn.id, sequence, note }),
      },
    });
    return { txn, prevFee, sequence };
  });

  // FININT event tripwire (§6): T8 committed — the watchdog re-verifies the
  // L-05 single-debit shape + fee allocation on the next debounced scan.
  finintPostCommitHook({ kind: "psp_charge", orderId: order.id });

  const truth = await walletTruth(wallet.id);
  return ok({
    orderNumber: order.orderNumber,
    pspFeeMinor: result.prevFee + pspFeeMinor,
    txnId: result.txn.id,
    sequence: result.sequence,
    wallet: { availableMinor: truth.availableMinor, pendingMinor: truth.pendingMinor },
  });
});

void toJson;
