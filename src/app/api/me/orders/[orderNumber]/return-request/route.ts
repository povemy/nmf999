import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import {
  RETURNABLE_STATUSES,
  evaluateReasonGate,
  evaluateReturnWindow,
  reasonCodeMeta,
  validateEvidence,
  defaultFeeBearer,
  getReturnWindowDays,
  type EvidenceItem,
} from "@/lib/returns-policy";
import type { MeAfterSalesDispute, ReturnRequestBody, ReturnRequestData, ReturnRequestsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// BUYER RETURN / EXCHANGE REQUESTS — STRICT, INSPECTION-GATED POLICY
// (2026-12-12 build; docs/policy/returns-refunds-cancellations-policy.md §5).
// ----------------------------------------------------------------------------
// POST guards, ALL server-side and in this order:
//   1. free-text description ≥ 10 chars (supporting detail, always required)
//   2. type ∈ {return, exchange}; reasonCode ∈ the six-code taxonomy with
//      per-code gates (change_of_mind double-gated; wrong_variant exchange
//      platform-gated; type/code compatibility)
//   3. status ∈ post-delivery set {delivered, received, completed} — paid/
//      processing/shipped EXIT the return path (the owner-observed anomaly);
//      partially_refunded stays blocked (OD-6)
//   4. window: now ≤ (deliveredAt ?? receivedAt ?? shippedAt) + window days —
//      every fallback anchor is logged and never extends the window; the
//      14-day auto-receipt does NOT extend it
//   5. evidence gate: fault_item (≥1) + outer_parcel + inner_packaging
//      (+ batch_serial when the product requires it); data-URL image sniff,
//      1.2 MB/image, ≤3/kind, total cap
//   6. exchange mechanics: replacementVariantId REQUIRED for exchange type —
//      same product, same price, active variant, single-item-line orders only
//      (Phase 1 guard, OD-3/OD-11)
//   7. open-request guard (any type — the shared duplicate guard)
//
// faultParty + feeBearer defaults are derived from the reason code and stored
// for finance. Money NEVER moves here — refunds stay in the seller-requested
// Refund flow; the seller approves → (awaiting_return → inspecting) → files
// the refund through the existing admin-gated chain.
// ============================================================================

/** Configurable first-response SLA for sellers (hours). */
const SELLER_RESPONSE_SLA_HOURS = 48;

export const POST = handle(async (req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as ReturnRequestBody & { evidence?: unknown; replacementVariantId?: unknown };

  // X-2 fix: throttle return creation (evidence payloads are large; the
  // duplicate guard below is transactional, but a per-shopper limit also
  // stops 6 MB-per-request storage spam). 5 requests per shopper per 10 min.
  rateLimit(req, "return-request", 5, 600_000);

  const reason = String(body.reason ?? "").trim();
  const type = body.type == null || String(body.type).trim() === "" ? "return" : String(body.type).trim().toLowerCase();
  const reasonCode = body.reasonCode == null || String(body.reasonCode).trim() === "" ? null : String(body.reasonCode).trim();

  if (reason.length < 10) {
    throw new ApiError(400, "VALIDATION", "Please describe the issue (at least 10 characters)");
  }
  // T-11 fix: bound the free-text description (it is copied into the message
  // thread and rendered on every after-sales surface).
  if (reason.length > 2000) {
    throw new ApiError(400, "VALIDATION", "Please keep the description under 2000 characters");
  }
  if (!["return", "exchange"].includes(type)) {
    throw new ApiError(400, "VALIDATION", "type must be 'return' or 'exchange'");
  }
  if (!reasonCode) {
    throw new ApiError(400, "VALIDATION", "Choose the reason that best describes what went wrong");
  }

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    select: {
      id: true, orderNumber: true, status: true, disputedFlag: true, storeId: true,
      deliveredAt: true, receivedAt: true, shippedAt: true,
      store: { select: { name: true, seller: { select: { email: true } } } },
      items: {
        select: {
          id: true, productId: true, variantId: true, title: true, variantLabel: true,
          qty: true, lineSubtotalMinor: true, unitPriceMinor: true,
          product: { select: { id: true, allowChangeOfMind: true, requiresSerialEvidence: true, status: true } },
          variant: { select: { id: true, priceMinor: true, isActive: true } },
        },
      },
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  // --- Guard 3: post-delivery statuses only (§5.3 — this closes the
  // paid/processing/shipped anomaly; those statuses belong to cancellation).
  if (!(RETURNABLE_STATUSES as readonly string[]).includes(order.status)) {
    throw new ApiError(
      409,
      "INVALID_STATUS",
      order.status === "partially_refunded"
        ? "This order already has a processed refund — contact the seller for further help"
        : `Return requests are only available after delivery (this order is '${order.status}')`
    );
  }

  // --- Guard 7: the shared duplicate guard (any open request of any type).
  const openReturn = await db.returnRequest.findFirst({
    where: { orderId: order.id, status: { in: ["requested", "info_requested", "escalated", "admin_review", "awaiting_return", "inspecting"] } },
    select: { id: true },
  });
  if (openReturn) {
    throw new ApiError(409, "RETURN_EXISTS", "There is already an open request for this order");
  }

  // --- Guard 4: the delivery-anchored window.
  const windowDays = await getReturnWindowDays();
  const windowEval = evaluateReturnWindow(order, windowDays, new Date());
  if (!windowEval.inWindow) {
    throw new ApiError(
      409,
      "WINDOW_CLOSED",
      "The return window for this order has closed. If the item is defective, contact support — Malaysian consumer law may still give you remedies, and we'll mediate with the seller."
    );
  }

  // --- Guard 2: reason-code gates (platform settings + product opt-in — the
  // change-of-mind product gate applies to EVERY product on the order).
  const allProductsAllowChangeOfMind = order.items.length > 0 && order.items.every((i) => i.product?.allowChangeOfMind === true);
  const gate = await evaluateReasonGate({
    reasonCode,
    type: type as "return" | "exchange",
    productAllowsChangeOfMind: allProductsAllowChangeOfMind,
  });
  if (!gate.ok) throw new ApiError(400, "REASON_NOT_ALLOWED", gate.message);

  const meta = reasonCodeMeta(reasonCode)!;

  // --- Guard 5: the evidence gate (§5.4).
  const requiresSerial = order.items.some((i) => i.product?.requiresSerialEvidence === true);
  const evidenceCheck = validateEvidence(body.evidence, { requiresSerial, missingItem: reasonCode === "missing_item" });
  if (!evidenceCheck.ok) {
    throw new ApiError(400, "EVIDENCE_REQUIRED", "Photos of the item, the inner packaging and the outer parcel are required", evidenceCheck.errors);
  }

  // --- Guard 6: exchange mechanics (§5.5, F2/F3/F4).
  let replacementVariantId: string | null = null;
  if (type === "exchange") {
    if (order.items.length !== 1) {
      throw new ApiError(400, "EXCHANGE_SINGLE_LINE_ONLY", "Exchanges are currently available for single-item orders — contact the seller for multi-item orders");
    }
    const line = order.items[0]!;
    const requestedId = body.replacementVariantId == null ? null : String(body.replacementVariantId).trim();
    if (!requestedId) {
      throw new ApiError(400, "VALIDATION", "Choose the replacement variant you'd like");
    }
    if (requestedId === line.variantId) {
      throw new ApiError(400, "VALIDATION", "Pick a different variant than the one you received");
    }
    const replacement = await db.productVariant.findUnique({
      where: { id: requestedId },
      select: { id: true, productId: true, priceMinor: true, isActive: true, stock: true },
    });
    if (!replacement || replacement.productId !== line.productId || !replacement.isActive) {
      throw new ApiError(400, "VALIDATION", "That replacement variant is not available for this product");
    }
    // Same-price variants only (OD-11 — price deltas have no buyer-pays-more rails).
    if (replacement.priceMinor !== line.unitPriceMinor) {
      throw new ApiError(400, "EXCHANGE_SAME_PRICE_ONLY", "Only same-price variants can be exchanged automatically — for a different-priced option, contact the seller");
    }
    replacementVariantId = replacement.id;
  }

  // --- missing_item + exchange = redelivery-only (nothing to send back):
  // recorded on the request; the seller respond route skips the
  // awaiting_return/inspecting states for this shape.
  const redeliveryOnly = type === "exchange" && reasonCode === "missing_item";

  const responseDueAt = new Date(Date.now() + SELLER_RESPONSE_SLA_HOURS * 3_600_000);
  // X-2/T-06 fix: the open-request duplicate guard + create are serialized on
  // the order row (SELECT … FOR UPDATE). The old findFirst-then-create pair
  // had no transaction and no unique constraint — 6 concurrent submits all
  // passed the stale guard and created 6 duplicate `requested` rows (live-
  // confirmed), which then multiplied restocks and queue counters downstream.
  const created = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
    const open = await tx.returnRequest.findFirst({
      where: { orderId: order.id, status: { in: ["requested", "info_requested", "escalated", "admin_review", "awaiting_return", "inspecting"] } },
      select: { id: true },
    });
    if (open) return null;
    return tx.returnRequest.create({
      data: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        storeId: order.storeId,
        shopperId: me.id,
        type: type as "return" | "exchange",
        reason,
        reasonCode: meta.code,
        faultParty: meta.faultParty,
        feeBearer: defaultFeeBearer(meta.code),
        evidenceJson: JSON.stringify(evidenceCheck.normalized),
        replacementVariantId,
        status: "requested",
        responseDueAt,
        messages: {
          create: {
            senderType: "shopper",
            senderName: me.fullName || me.email,
            body: reason,
          },
        },
      },
    });
  });
  if (!created) {
    throw new ApiError(409, "RETURN_EXISTS", "There is already an open request for this order");
  }

  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "order.return_requested",
    entityType: "order",
    entityId: order.id,
    meta: { orderNumber: order.orderNumber, type, reasonCode, faultParty: meta.faultParty, returnRequestId: created.id, redeliveryOnly },
  });
  // Route to the seller (first-line responsibility) — best-effort notification.
  if (order.store?.seller?.email) {
    await notify({
      event: "return.requested",
      channel: "email",
      recipient: order.store.seller.email,
      subject: `New ${type} request for order ${order.orderNumber} (${meta.label})`,
      dedupKey: `return_requested:${created.id}`,
    }).catch(() => undefined);
  }

  const payload: ReturnRequestData = {
    id: created.id,
    orderId: order.id,
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    type: type as ReturnRequestData["type"],
    reason,
    status: created.status,
    createdAt: created.createdAt.toISOString(),
  };
  return ok(payload);
});

// GET — buyer-side visibility: current ReturnRequests for the order (new
// model) + legacy Dispute rows (orders from before the refactor).
export const GET = handle(async (_req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    select: { id: true, orderNumber: true, status: true },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  const [returns, disputes] = await Promise.all([
    db.returnRequest.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
      include: { messages: { orderBy: { createdAt: "asc" } } },
    }),
    db.dispute.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: "desc" },
      select: { id: true, reason: true, status: true, resolution: true, createdAt: true, resolvedAt: true },
    }),
  ]);

  const payload: ReturnRequestsData & {
    returns: {
      id: string;
      type: string;
      reason: string;
      reasonCode: string | null;
      faultParty: string | null;
      status: string;
      resolutionNote: string | null;
      inspectionNote: string | null;
      feeBearer: string | null;
      returnFeeMinor: number | null;
      redeliveryFeeMinor: number | null;
      feeSettlement: string | null;
      feeSettledAt: string | null;
      replacementVariantId: string | null;
      replacementDispatchedAt: string | null;
      responseDueAt: string | null;
      respondedAt: string | null;
      resolvedAt: string | null;
      escalatedAt: string | null;
      createdAt: string;
      messages: { senderType: string; senderName: string; body: string; createdAt: string }[];
    }[];
  } = {
    orderNumber: order.orderNumber,
    orderStatus: order.status,
    disputes: disputes.map((d): MeAfterSalesDispute => ({
      id: d.id,
      reason: d.reason,
      status: d.status,
      resolution: d.resolution,
      createdAt: d.createdAt.toISOString(),
      resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
    })),
    returns: returns.map((r) => ({
      id: r.id,
      type: r.type,
      reason: r.reason,
      reasonCode: r.reasonCode,
      faultParty: r.faultParty,
      status: r.status,
      resolutionNote: r.resolutionNote,
      inspectionNote: r.inspectionNote,
      feeBearer: r.feeBearer,
      returnFeeMinor: r.returnFeeMinor,
      redeliveryFeeMinor: r.redeliveryFeeMinor,
      feeSettlement: r.feeSettlement,
      feeSettledAt: r.feeSettledAt ? r.feeSettledAt.toISOString() : null,
      replacementVariantId: r.replacementVariantId,
      replacementDispatchedAt: r.replacementDispatchedAt ? r.replacementDispatchedAt.toISOString() : null,
      responseDueAt: r.responseDueAt ? r.responseDueAt.toISOString() : null,
      respondedAt: r.respondedAt ? r.respondedAt.toISOString() : null,
      resolvedAt: r.resolvedAt ? r.resolvedAt.toISOString() : null,
      escalatedAt: r.escalatedAt ? r.escalatedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      messages: r.messages.map((m) => ({
        senderType: m.senderType,
        senderName: m.senderName,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    })),
  };
  return ok(payload);
});

/** Re-exported for route consumers that need the evidence shape (kept local
 * to avoid importing the policy lib client-side). */
export type { EvidenceItem };
