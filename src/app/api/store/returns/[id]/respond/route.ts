import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { getMaxFeeMinor, validateFeeDecision, settlementFor, POST_DELIVERY_STATUSES, PRE_FULFILMENT_STATUSES, type FeeBearer } from "@/lib/returns-policy";
import { executeCancelRefundChain, resolveAutoProcessGrant } from "@/lib/cancel-refund-chain";

// ============================================================================
// POST /api/store/returns/[id]/respond (requireActiveSellerStore)
// SELLER DECISION MACHINE — strict, inspection-gated (returns spec §5.5).
// ----------------------------------------------------------------------------
//   {action: "approve"|"reject"|"request_info"|"resolve"|"mark_received"|
//            "inspect"|"dispatch_replacement"|"mark_fee_settled"|"close", …}
//
// State machine:
//   requested/info_requested ─(approve {requireReturn})─► awaiting_return | approved
//   awaiting_return ─(mark_received)─► inspecting
//   inspecting ─(inspect {pass})─► approved (+inspectedAt/inspectionNote)
//   inspecting ─(inspect {fail})─► rejected (+inspectionNote required)
//   approved exchange ─(dispatch_replacement)─► replacementDispatchedAt
//   approved exchange ─(resolve)─► resolved ("exchange completed")
//   awaiting_return ─(close, note required)─► cancelled  [F7 no-show close]
//   requested/info_requested ─(buyer: cancel/escalate)─► … (separate routes)
//
// CANCEL-TYPE requests ride the same machine minus awaiting_return/inspecting
// (nothing to ship back): approve | reject | request_info only. Approve runs
// the C3 chain with a SELLER actor and is valid ONLY while the order is still
// `paid`/`processing` (audit F1 — a shipped order may already be handed to
// the courier; the seller cannot approve-with-refund there).
//
// Money NEVER moves on return/exchange paths here — the seller files the
// refund (existing admin-gated flow); the C3 chain on cancel-approve is the
// sanctioned exception (it rides the same process internals).
// admin_review requests are admin territory (409 here).
// ============================================================================

const ACTIONS = ["approve", "reject", "request_info", "resolve", "mark_received", "inspect", "dispatch_replacement", "mark_fee_settled", "close"] as const;
type Action = (typeof ACTIONS)[number];

/** T-05 fix: the buyer is notified of EVERY seller decision on their request.
 * The old code notified only on the terminal `close` action — approve, reject
 * (the most consequential outcome), info requests, inspection results and
 * replacement dispatch were all silent, forcing the buyer to poll. */
async function notifyBuyerOfDecision(action: string, shopperId: string, orderNumber: string, returnRequestId: string): Promise<void> {
  const buyer = await db.shopperUser.findUnique({ where: { id: shopperId }, select: { email: true } });
  if (!buyer) return;
  const labels: Record<string, string> = {
    approve: "approved",
    reject: "rejected",
    request_info: "seller requested more info",
    resolve: "resolved",
    mark_received: "return parcel received",
    inspect: "inspected",
    dispatch_replacement: "replacement dispatched",
    mark_fee_settled: "fee recorded",
    close: "closed",
  };
  await notify({
    event: `return.${action}`,
    channel: "email",
    recipient: buyer.email,
    subject: `Your ${orderNumber} request: ${labels[action] ?? action}`,
    dedupKey: `return_${action}:${returnRequestId}`,
  }).catch(() => undefined);
}

export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    note?: string;
    requireReturn?: boolean;
    feeBearer?: string;
    returnFeeMinor?: number;
    redeliveryFeeMinor?: number;
    pass?: boolean;
    restock?: boolean;
  };

  const action = String(body.action ?? "") as Action;
  if (!ACTIONS.includes(action)) throw new ApiError(400, "VALIDATION", `action must be one of: ${ACTIONS.join(", ")}`);
  const note = String(body.note ?? "").trim();
  if ((action === "reject" || action === "close") && note.length < 4) {
    throw new ApiError(400, "VALIDATION", "A short explanation is required when rejecting or closing a request");
  }
  // T-11 fix: bound the note (it lands in ReturnMessage bodies and
  // resolutionNote, rendered on every after-sales surface).
  if (note.length > 2000) {
    throw new ApiError(400, "VALIDATION", "Notes are limited to 2000 characters");
  }

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: {
      id: true, storeId: true, status: true, orderNumber: true, orderId: true, shopperId: true,
      type: true, reasonCode: true, faultParty: true, respondedAt: true, escalatedAt: true,
      feeBearer: true, replacementVariantId: true, replacementDispatchedAt: true, feeSettledAt: true,
    },
  });
  if (!rr || rr.storeId !== store.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (rr.status === "admin_review") {
    throw new ApiError(409, "ADMIN_REVIEW", "This request is with NOMOFEE after-sales — only an admin can resolve it");
  }
  // Escalated requests are with platform mediation — but an APPROVED exchange
  // that was escalated after approval must still be able to complete its
  // physical legs (dispatch the replacement / record the fee). Only the
  // DECISION actions are blocked while escalated (T-09 fix — the old blanket
  // block dead-ended every approved exchange the buyer escalated).
  if ((rr.escalatedAt || rr.status === "escalated") && !["dispatch_replacement", "mark_fee_settled"].includes(action)) {
    throw new ApiError(409, "ESCALATED", "This request is with platform mediation — await admin resolution");
  }
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `This request is already '${rr.status}'`);
  }

  const isCancel = rr.type === "cancel";
  const now = new Date();

  // ===========================================================================
  // PRE-FULFILMENT ROUTING (2026-12-11 fix) — a return/exchange-type request
  // on an order that has NOT been delivered has no parcel to ship back:
  // approving it means "refund now". Legacy return-type rows filed on
  // unfulfilled orders by the pre-policy build (the NM-103707 stalemate:
  // approve → awaiting_return on an undelivered order → no refund ever fires
  // → the buyer's order stays "To Ship" forever) are routed through the SAME
  // C3 chain as cancel-type approvals, with the stored type healed to
  // "cancel" so every surface classifies the request as the refund it is.
  // Shipped orders stay blocked (audit F1 — the parcel may already be with
  // the courier; the buyer can use the return flow after delivery).
  // ===========================================================================
  let treatAsCancel = isCancel;
  if (!isCancel && action === "approve") {
    const order = await db.order.findUnique({ where: { id: rr.orderId }, select: { status: true } });
    const os = order?.status;
    if (os && !(POST_DELIVERY_STATUSES as readonly string[]).includes(os)) {
      if (os === "shipped") {
        throw new ApiError(
          409,
          "PARCEL_IN_TRANSIT",
          "The parcel is on its way to the buyer — a refund can only be approved once it is delivered (the buyer can then use the return flow)."
        );
      }
      if ((PRE_FULFILMENT_STATUSES as readonly string[]).includes(os)) {
        treatAsCancel = true; // instant refund — nothing to ship back
      } else {
        throw new ApiError(409, "INVALID_STATUS", `Cannot approve this request while the order is '${os}'`);
      }
    }
  }

  // --- Action-specific state guards -----------------------------------------
  switch (action) {
    case "approve":
    case "reject":
    case "request_info":
      if (!["requested", "info_requested"].includes(rr.status)) {
        throw new ApiError(409, "STATE_INVALID", `Cannot ${action} a request in status '${rr.status}'`);
      }
      break;
    case "mark_received":
      if (rr.status !== "awaiting_return") throw new ApiError(409, "STATE_INVALID", "Only requests awaiting the buyer's return can be marked received");
      break;
    case "inspect":
      if (rr.status !== "inspecting") throw new ApiError(409, "STATE_INVALID", "Only received returns can be inspected");
      if (typeof body.pass !== "boolean") throw new ApiError(400, "VALIDATION", "inspect requires pass: true | false");
      if (body.pass === false && note.length < 4) throw new ApiError(400, "VALIDATION", "An inspection-failure note is required (min 4 characters)");
      break;
    case "dispatch_replacement":
      if (rr.status !== "approved" || rr.type !== "exchange") throw new ApiError(409, "STATE_INVALID", "Only approved exchanges can dispatch a replacement");
      if (rr.replacementDispatchedAt) throw new ApiError(409, "STATE_INVALID", "The replacement was already dispatched");
      if (rr.feeBearer === "buyer" && !rr.feeSettledAt) {
        throw new ApiError(409, "FEE_NOT_SETTLED", "Mark the buyer's replacement-shipping fee as received before dispatching");
      }
      break;
    case "mark_fee_settled":
      if (rr.status !== "approved" || rr.type !== "exchange") throw new ApiError(409, "STATE_INVALID", "Fees are recorded on approved exchanges");
      if (rr.feeSettledAt) throw new ApiError(409, "STATE_INVALID", "The fee is already marked as settled");
      break;
    case "resolve":
      if (rr.status !== "approved") throw new ApiError(409, "STATE_INVALID", "Only approved requests can be resolved");
      if (note.length < 4) throw new ApiError(400, "VALIDATION", "A short resolution note is required");
      // T-04 fix: a RETURN may only be resolved once the buyer actually got
      // their money (a processed refund linked to this request). The old path
      // let the seller close an approved return with just a note — zero
      // payout, and the buyer permanently lost the right to escalate.
      // An EXCHANGE may only be resolved once the replacement was dispatched.
      if (rr.type === "return") {
        const paidRefund = await db.refund.findFirst({
          where: { returnRequestId: rr.id, status: "processed" },
          select: { id: true },
        });
        if (!paidRefund) {
          throw new ApiError(
            409,
            "REFUND_REQUIRED",
            "A return can only be resolved after the buyer's refund has been processed. File the refund from the order (link it to this request) and wait for processing."
          );
        }
      }
      if (rr.type === "exchange" && !rr.replacementDispatchedAt) {
        throw new ApiError(409, "DISPATCH_REQUIRED", "An exchange can only be resolved after the replacement has been dispatched");
      }
      break;
    case "close":
      if (rr.status !== "awaiting_return") throw new ApiError(409, "STATE_INVALID", "Only requests awaiting the buyer's return can be closed (no-show)");
      break;
  }

  // ===========================================================================
  // CANCEL-TYPE approve (incl. pre-fulfilment legacy rows) — the C3 chain with
  // a SELLER actor (audit F1).
  // ===========================================================================
  if (treatAsCancel && action === "approve") {
    const order = await db.order.findUnique({
      where: { id: rr.orderId },
      include: {
        shipment: { select: { status: true } },
        store: { select: { seller: { select: { email: true, wallet: { select: { id: true } } } } } },
        returnRequests: { where: { status: { in: ["requested", "info_requested", "escalated", "admin_review", "awaiting_return", "inspecting"] }, id: { not: rr.id } }, select: { id: true } },
      },
    });
    if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");
    if (order.status === "shipped") {
      throw new ApiError(
        409,
        "PARCEL_IN_TRANSIT",
        "The parcel may already be handed to the courier — you cannot approve a refund on a shipped order. Request info, reject, or wait for delivery (the buyer can then use the return flow)."
      );
    }
    if (!["paid", "processing"].includes(order.status)) {
      throw new ApiError(409, "INVALID_STATUS", `Cannot approve a cancellation while the order is '${order.status}'`);
    }
    if (order.returnRequests.length > 0) {
      throw new ApiError(409, "RETURN_EXISTS", "Another request is open on this order");
    }

    const grant = await resolveAutoProcessGrant();
    const result = await executeCancelRefundChain({
      order: {
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        totalMinor: order.totalMinor,
        currency: order.currency,
        customerEmail: order.customerEmail,
        storeId: order.storeId,
      },
      actor: me.email,
      note: `Cancellation approved by seller (${me.displayName || me.fullName})`,
      requestedBy: "seller",
      allowAutoProcess: grant.allow,
      degradeReason: grant.reason ?? undefined,
      walletId: order.store.seller?.wallet?.id ?? null,
      returnRequestId: rr.id,
    });
    if (!result.cancelled) {
      throw new ApiError(409, "STATE_INVALID", `The order moved to '${result.alreadyMoved}' before the approval landed — refresh and re-check`);
    }

    await db.returnRequest.update({
      where: { id: rr.id },
      data: {
        // Type healing — legacy return/exchange rows approved pre-fulfilment
        // become "cancel" so the buyer inbox, seller queue and order detail
        // all classify the request as the refund it actually was.
        ...(rr.type !== "cancel" ? { type: "cancel" } : {}),
        status: "resolved",
        resolvedAt: now,
        respondedAt: rr.respondedAt ?? now,
        resolutionNote: `Cancelled with refund ${result.refundStatus === "processed" ? "processed" : "filed (awaiting admin processing)"} · refund ${result.refundId}`,
      },
    });
    if (note) {
      await db.returnMessage.create({
        data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
      });
    }
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.approve_cancel",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber, refundId: result.refundId, refundStatus: result.refundStatus, degradedReason: result.degradedReason },
    });
    return ok({ id: rr.id, status: "resolved", refund: { id: result.refundId, status: result.refundStatus, degradedReason: result.degradedReason } });
  }

  if (isCancel && !["reject", "request_info"].includes(action)) {
    throw new ApiError(400, "VALIDATION", "Cancellation requests support approve, reject and request_info only");
  }

  // ===========================================================================
  // RETURN / EXCHANGE actions.
  // ===========================================================================
  if (action === "approve") {
    const requireReturn = body.requireReturn !== false; // default true
    // --- Fee decision (§5.6): bearer default from fault party; the seller
    // may volunteer to bear MORE (buyer→seller) but never less on
    // seller-fault codes; amounts ≤ returns.max_fee_minor.
    const maxFeeMinor = await getMaxFeeMinor();
    const requestedBearer = (body.feeBearer === "seller" || body.feeBearer === "buyer" ? body.feeBearer : null) as FeeBearer | null;
    // X-5 fix: reject non-numeric fees up front — Math.round(NaN) is NaN, which
    // used to pass the range gate (NaN comparisons are false) and die later as
    // a Prisma Int error (or silently coerce to NULL — a lost fee).
    const parsedReturnFee = body.returnFeeMinor == null ? null : Number(body.returnFeeMinor);
    const parsedRedeliveryFee = body.redeliveryFeeMinor == null ? null : Number(body.redeliveryFeeMinor);
    if ((parsedReturnFee != null && !Number.isSafeInteger(parsedReturnFee)) || (parsedRedeliveryFee != null && !Number.isSafeInteger(parsedRedeliveryFee))) {
      throw new ApiError(400, "VALIDATION", "Fee amounts must be whole numbers (minor units)");
    }
    const returnFeeMinor = parsedReturnFee;
    const redeliveryFeeMinor = parsedRedeliveryFee;
    const feeError = validateFeeDecision({
      reasonCode: rr.reasonCode,
      requestedBearer,
      returnFeeMinor,
      redeliveryFeeMinor,
      maxFeeMinor,
      type: rr.type as "return" | "exchange",
    });
    if (feeError === "FEE_BEARER_TOO_LOW") {
      throw new ApiError(409, "FEE_POLICY", "On seller-fault reasons the return cost cannot be pushed to the buyer");
    }
    if (feeError === "FEE_ABOVE_CAP") {
      throw new ApiError(409, "FEE_POLICY", `Fees are capped at RM ${(maxFeeMinor / 100).toFixed(2)} per leg`);
    }
    if (feeError === "FEE_INVALID") {
      throw new ApiError(400, "VALIDATION", "Fee amounts must be whole numbers (minor units)");
    }
    const bearer = requestedBearer ?? (rr.feeBearer as FeeBearer | null) ?? "seller";
    const settlement = settlementFor(rr.type as "return" | "exchange", bearer);

    // --- Exchange mechanics: soft stock check at approval (blocks at zero).
    if (rr.type === "exchange" && rr.replacementVariantId) {
      const replacement = await db.productVariant.findUnique({
        where: { id: rr.replacementVariantId },
        select: { stock: true, isActive: true },
      });
      if (!replacement || !replacement.isActive || replacement.stock <= 0) {
        throw new ApiError(409, "OUT_OF_STOCK", "The chosen replacement variant is out of stock — request info to agree on an alternative, or reject");
      }
    }

    // --- missing_item + exchange = redelivery-only: nothing to ship back —
    // approve goes straight to `approved` (skips awaiting_return/inspecting).
    const redeliveryOnly = rr.type === "exchange" && rr.reasonCode === "missing_item";
    const nextStatus = requireReturn && !redeliveryOnly ? "awaiting_return" : "approved";

    const updated = await db.$transaction(async (tx) => {
      await tx.returnRequest.update({
        where: { id: rr.id },
        data: {
          status: nextStatus,
          feeBearer: bearer,
          returnFeeMinor,
          redeliveryFeeMinor,
          feeSettlement: settlement,
          respondedAt: rr.respondedAt ?? now,
          resolutionNote: note || null,
        },
      });
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.approve",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber, status: nextStatus, feeBearer: bearer, returnFeeMinor, redeliveryFeeMinor, feeSettlement: settlement },
    });
    await notifyBuyerOfDecision("approve", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status, feeBearer: bearer, feeSettlement: settlement });
  }

  if (action === "reject" || action === "request_info") {
    const nextStatus = action === "reject" ? "rejected" : "info_requested";
    const updated = await db.$transaction(async (tx) => {
      await tx.returnRequest.update({
        where: { id: rr.id },
        data: {
          status: nextStatus,
          resolutionNote: action === "reject" ? note || null : rr.status === "requested" ? note || null : undefined,
          respondedAt: rr.respondedAt ?? now,
          resolvedAt: action === "reject" ? now : null,
        },
      });
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: `return.${action}`,
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber, status: updated?.status },
    });
    await notifyBuyerOfDecision(action, rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status });
  }

  if (action === "mark_received") {
    const updated = await db.$transaction(async (tx) => {
      await tx.returnRequest.update({
        where: { id: rr.id },
        data: { status: "inspecting" },
      });
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.mark_received",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber },
    });
    await notifyBuyerOfDecision("mark_received", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status });
  }

  if (action === "inspect") {
    const pass = body.pass === true;
    // Restock the returned item when the seller marks it resalable (default
    // mirrors Refund.restock = true). The original ordered variant gets its
    // units back with a dedicated InventoryLog reason.
    const restock = body.restock !== false;
    const updated = await db.$transaction(async (tx) => {
      // CAS on the inspecting status — two concurrent inspect-pass calls both
      // restocked under the old unconditional update (N-1 multiplier).
      const claim = await tx.returnRequest.updateMany({
        where: { id: rr.id, status: "inspecting" },
        data: {
          status: pass ? "approved" : "rejected",
          inspectedAt: now,
          inspectionNote: note || null,
          resolvedAt: pass ? null : now,
          resolutionNote: pass ? note || null : `Inspection failed: ${note}`,
        },
      });
      if (claim.count === 0) {
        throw new ApiError(409, "STATE_INVALID", "The request changed state — refresh and re-check");
      }
      if (pass && restock) {
        // N-1 fix: cap the restock by EVERY prior restock on this order —
        // refund restocks AND other inspections on the same order. Duplicate
        // request rows (now blocked at creation) used to multiply this: each
        // duplicate inspected-pass added the full quantity again.
        const restockedAlready = new Map<string, number>();
        const priorLogs = await tx.inventoryLog.findMany({
          where: {
            OR: [
              { reason: "return_inspection" },
              { reason: "refund_restock" },
            ],
          },
          select: { variantId: true, delta: true, refId: true },
        });
        const orderRRIds = new Set(
          (await tx.returnRequest.findMany({ where: { orderId: rr.orderId }, select: { id: true } })).map((r) => r.id)
        );
        const refundIds = new Set(
          (await tx.refund.findMany({ where: { orderId: rr.orderId }, select: { id: true } })).map((r) => r.id)
        );
        for (const l of priorLogs) {
          if (!l.variantId || !l.refId) continue;
          if (orderRRIds.has(l.refId) || refundIds.has(l.refId)) {
            restockedAlready.set(l.variantId, (restockedAlready.get(l.variantId) ?? 0) + l.delta);
          }
        }
        const items = await tx.orderItem.findMany({ where: { orderId: rr.orderId }, select: { variantId: true, qty: true } });
        for (const it of items) {
          if (!it.variantId || it.qty <= 0) continue;
          const already = restockedAlready.get(it.variantId) ?? 0;
          const units = Math.max(0, it.qty - already);
          if (units <= 0) continue;
          await tx.productVariant.update({ where: { id: it.variantId }, data: { stock: { increment: units } } });
          await tx.inventoryLog.create({
            data: { variantId: it.variantId, delta: units, reason: "return_inspection", refId: rr.id },
          });
        }
      }
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: pass ? "return.inspect_pass" : "return.inspect_fail",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber, restock: pass ? restock : undefined },
    });
    await notifyBuyerOfDecision("inspect", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status, inspectionNote: note || null });
  }

  if (action === "mark_fee_settled") {
    const updated = await db.$transaction(async (tx) => {
      await tx.returnRequest.update({ where: { id: rr.id }, data: { feeSettledAt: now } });
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note || "Replacement-shipping fee received" },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.fee_settled",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber },
    });
    await notifyBuyerOfDecision("mark_fee_settled", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status, feeSettledAt: now.toISOString() });
  }

  if (action === "dispatch_replacement") {
    // HARD stock re-check at the dispatch moment (F2): blocks dispatch if the
    // replacement sold out between approval and dispatch.
    if (!rr.replacementVariantId) throw new ApiError(409, "STATE_INVALID", "No replacement variant on this request");
    const updated = await db.$transaction(async (tx) => {
      // X-3 fix: claim the dispatch with a CAS — concurrent double-clicks both
      // passed the stale pre-read guard and decremented stock 6× for one
      // exchange (live-confirmed negative stock). The stock decrement is also
      // conditional (stock >= 1) so it can never drive a negative level.
      const dispatchClaim = await tx.returnRequest.updateMany({
        where: { id: rr.id, replacementDispatchedAt: null },
        data: { replacementDispatchedAt: now },
      });
      if (dispatchClaim.count === 0) {
        throw new ApiError(409, "STATE_INVALID", "The replacement was already dispatched");
      }
      const stockClaim = await tx.productVariant.updateMany({
        where: { id: rr.replacementVariantId!, isActive: true, stock: { gte: 1 } },
        data: { stock: { decrement: 1 } },
      });
      if (stockClaim.count === 0) {
        throw new ApiError(409, "OUT_OF_STOCK", "The replacement variant sold out since approval — restock it or agree on an alternative with the buyer");
      }
      await tx.inventoryLog.create({
        data: { variantId: rr.replacementVariantId!, delta: -1, reason: "exchange_replacement", refId: rr.id },
      });
      if (note) {
        await tx.returnMessage.create({
          data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
        });
      }
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.dispatch_replacement",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber, replacementVariantId: rr.replacementVariantId },
    });
    await notifyBuyerOfDecision("dispatch_replacement", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status, replacementDispatchedAt: now.toISOString() });
  }

  if (action === "resolve") {
    const updated = await db.$transaction(async (tx) => {
      // CAS on approved — a concurrent buyer escalation between the guard and
      // this write must not be overwritten.
      const claim = await tx.returnRequest.updateMany({
        where: { id: rr.id, status: "approved" },
        data: { status: "resolved", resolvedAt: now, resolutionNote: note },
      });
      if (claim.count === 0) {
        throw new ApiError(409, "STATE_INVALID", "The request changed state — refresh and re-check");
      }
      await tx.returnMessage.create({
        data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
      });
      return tx.returnRequest.findUnique({ where: { id: rr.id } });
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "return.resolve",
      entityType: "return_request",
      entityId: rr.id,
      meta: { orderNumber: rr.orderNumber },
    });
    await notifyBuyerOfDecision("resolve", rr.shopperId, rr.orderNumber, rr.id);
    return ok({ id: rr.id, status: updated?.status });
  }

  // action === "close" — awaiting_return no-show close (F7): manual only, no
  // cron (frozen invariant). Note already validated (≥ 4 chars).
  const closed = await db.$transaction(async (tx) => {
    await tx.returnRequest.update({
      where: { id: rr.id },
      data: { status: "cancelled", resolvedAt: now, resolutionNote: `Closed by seller (buyer never shipped the return): ${note}` },
    });
    await tx.returnMessage.create({
      data: { returnRequestId: rr.id, senderType: "seller", senderName: me.displayName || me.fullName, body: note },
    });
    return tx.returnRequest.findUnique({ where: { id: rr.id } });
  });
  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: "return.close_no_show",
    entityType: "return_request",
    entityId: rr.id,
    meta: { orderNumber: rr.orderNumber },
  });

  const buyer = await db.shopperUser.findUnique({ where: { id: rr.shopperId }, select: { email: true } });
  if (buyer) {
    await notify({
      event: `return.${action}`,
      channel: "email",
      recipient: buyer.email,
      subject: `Your ${rr.orderNumber} request: ${action === "close" ? "closed" : "updated"}`,
      dedupKey: `return_${action}:${rr.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: rr.id, status: closed?.status });
});
