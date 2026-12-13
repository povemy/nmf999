import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { eligibleForAdminCancel } from "@/lib/fulfilment-policy";
import { cancelRefundFeasible, executeCancelRefundChain, resolveAutoProcessGrant } from "@/lib/cancel-refund-chain";

export const dynamic = "force-dynamic";

// ============================================================================
// S3-F2 (three-stage regression, 2026-12-14): Prisma pool/transaction
// errors are TRANSIENT system conditions, never business outcomes — every
// layer of the C1 path below converts them to the graceful 409 CANCEL_IN_FLIGHT
// conflict instead of a raw 500. NOTE: the error CODE (P2024/P2028/P2034)
// lives in the `code` property — the human message does NOT always contain
// it (e.g. "Unable to start a transaction in the given time."), so the test
// below checks both. S3-F3 adds the admission-control lock on top: see the
// C1 gate below.
const TRANSIENT_DB_ERROR =
  /Transaction already closed|transaction.*expired|Unable to start a transaction|Timed out fetching|connection pool|write conflict|deadlock|could not obtain lock/i;
function isTransientDbError(e: unknown): boolean {
  if (e != null && typeof e === "object") {
    const code = (e as { code?: unknown }).code;
    if (code === "P2024" || code === "P2028" || code === "P2034") return true;
  }
  const msg = e instanceof Error ? e.message : String(e);
  return TRANSIENT_DB_ERROR.test(msg);
}

// POST /api/me/orders/[orderNumber]/cancel — the buyer's single Cancel action,
// SERVER-DECIDED PATH (returns spec §5.1 C2, amended 2026-12-12 with C4b):
//
//   payment_pending                 → 409 "awaiting payment"
//   C1 gate passes (paid + unpacked)→ instant cancel + C3 refund chain
//   missed-fulfilment eligibility   → C4b: admin_review request (no seller
//                                      approval; Admin Cancellation Queue)
//   otherwise (processing/shipped)  → C4a: seller-review cancel request
//
// C1 GATE: status = "paid" AND fulfilledAt IS NULL AND trackingNumber IS NULL
// AND no platform Shipment row (BOOKED…DELIVERED). Implemented as a
// conditional updateMany (CAS) inside the chain transaction — race-safe
// against the seller's (now also CAS-guarded) fulfill transition.
//
// C3 CHAIN (executeCancelRefundChain): cancel + restock + voucher restore +
// system Refund auto-approved, auto-processed behind the kill-switch setting
// (orders.self_cancel_auto_refund) AND the PSP interlock (any non-mock
// provider ON → degrade to admin process; the cancel itself always succeeds).
// WALLET-SHORTFALL FALLBACK (superseded for sentinel-hold orders by
// release-into-refund — 2026-12-12 owner decision Q1): when the wallet
// cannot absorb the refund even after the hold pre-step, the order is NOT
// cancelled; the endpoint falls back to the C4a request path so the seller
// and admin stay in the loop (never move money you can't cover).
//
// NO AUTOMATIC REFUND EVER RUNS ON THE C4a/C4b PATHS — button availability
// and request creation never move money; only the admin process route (and
// the C1/C3 chain) may.
// ============================================================================

/** Statuses that mean a request (any type) is still open on the order — the
 * shared duplicate guard blocks contradictory requests (a return AND a cancel). */
const OPEN_REQUEST_STATUSES = ["requested", "info_requested", "escalated", "admin_review", "awaiting_return", "inspecting"];

/** Platform-shipment statuses that block the C1 instant path (a booking
 * exists ⇒ the seller has a fulfilment artefact). */
const BLOCKING_SHIPMENT_STATUSES = ["PENDING_BOOKING", "BOOKED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];

/** Configurable first-response SLA for sellers (hours) — C4a requests. */
const SELLER_RESPONSE_SLA_HOURS = 48;

export const POST = handle(async (req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;

  // X-7/R-13 fix: throttle the cancel endpoint (it drives instant auto-refunds
  // and the seller bears a per-payment PSP fee — unbounded retries also made
  // the X-1 race free to spam). 10 cancels per shopper per 10 minutes.
  rateLimit(req, "order-cancel", 10, 600_000);

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    include: {
      shipment: { select: { status: true } },
      store: { select: { name: true, seller: { select: { email: true, wallet: { select: { id: true } } } } } },
      returnRequests: { where: { status: { in: OPEN_REQUEST_STATUSES } }, select: { id: true, type: true, status: true } },
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  // --- payment_pending → the order auto-expires; nothing to cancel manually.
  if (order.status === "payment_pending") {
    throw new ApiError(409, "INVALID_STATUS", "This order is not paid yet — it auto-expires within 30 minutes if payment is not completed");
  }

  // --- Shared duplicate guard: ANY open request (return, exchange, cancel)
  // blocks a new one — contradictory requests on one order are impossible.
  if (order.returnRequests.length > 0) {
    const open = order.returnRequests[0]!;
    throw new ApiError(
      409,
      "RETURN_EXISTS",
      open.status === "admin_review"
        ? "A cancellation request for this order is already with our team"
        : "There is already an open request for this order"
    );
  }

  const now = new Date();

  // --- Terminal / post-delivery states: cancellation N/A (returns only).
  if (["cancelled", "refunded", "payment_expired"].includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", `Order is already '${order.status}'`);
  }
  if (["delivered", "received", "completed", "partially_refunded"].includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", "This order has been delivered — use the return flow instead");
  }

  // ==========================================================================
  // PATH 1 — C1 instant self-cancel (paid + unpacked).
  // ==========================================================================
  const c1GatePasses =
    order.status === "paid" &&
    order.fulfilledAt == null &&
    order.trackingNumber == null &&
    !(order.shipment && BLOCKING_SHIPMENT_STATUSES.includes(order.shipment.status));

  if (c1GatePasses) {
    // Kill-switch + interlock resolution (the grant is the setting; the PSP
    // state is the condition — fail-closed, never mutates the setting).
    const grant = await resolveAutoProcessGrant();

    // S3-F3 (three-stage regression, 2026-12-14) — convoy admission control.
    // A 6-way concurrent-cancel convoy used to have EVERY member run the
    // expensive walletTruth feasibility scan AND open its own chain
    // transaction simultaneously: the DB pool saturated, the leader's own
    // chain starved mid-transaction and expired, and the order ended up with
    // NO cancel at all plus raw 500s (R-X2a). The C4b/C4a paths below already
    // serialize rivals on the order row (the X-2/C-03 fix); the C1 path now
    // does the same, but with NOWAIT so followers fail FAST (a lock-only
    // rejection costs nothing) instead of stacking load: at most ONE member
    // becomes the leader and proceeds to feasibility + chain; everyone else
    // gets the graceful conflict immediately. The chain's internal CAS
    // (casStatuses: ["paid"]) remains the ultimate correctness guard — the
    // lock is admission control, not the safety mechanism itself.
    let leader = false;
    try {
      leader = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE NOWAIT`;
        const fresh = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } });
        return fresh?.status === "paid";
      }, { timeout: 10_000 });
    } catch (e) {
      if (isTransientDbError(e)) {
        throw new ApiError(
          409,
          "CANCEL_IN_FLIGHT",
          "Another cancellation attempt for this order is still completing — refresh your order to see its current state"
        );
      }
      throw e;
    }
    if (!leader) {
      // The lock was ours but the order was no longer C1-eligible (a rival
      // seller fulfil won between the route read and the lock) — re-read fresh
      // state and fall through to the C4b/C4a request paths below.
      const fresh = await db.order.findUnique({
        where: { id: order.id },
        include: { shipment: { select: { status: true } } },
      });
      if (fresh) {
        order.status = fresh.status;
        order.fulfilledAt = fresh.fulfilledAt;
        order.shipment = fresh.shipment;
      }
    } else {
    // Wallet-shortfall pre-check (spec C3 valve 2): feasible = wallet truth +
    // sentinel-hold release-into-refund (+ the frozen PSP-fee tolerance) covers
    // the full refund. On shortfall do NOT cancel — fall through to the request
    // path below.
    //
    // S3-F2: under a concurrent-cancel convoy the walletTruth aggregates
    // inside cancelRefundFeasible can exhaust the Prisma pool's wait budget
    // (P2024 "Timed out fetching a new connection") — this pre-check
    // previously threw a raw 500 with no request created; converted to the
    // same graceful conflict as the chain below so the client retries.
    let feasible: boolean;
    try {
      feasible = await cancelRefundFeasible(order.id, order.store.seller?.wallet?.id ?? null, order.totalMinor);
    } catch (e) {
      if (isTransientDbError(e)) {
        throw new ApiError(
          409,
          "CANCEL_IN_FLIGHT",
          "Another cancellation attempt for this order is still completing — refresh your order to see its current state"
        );
      }
      throw e;
    }
    if (feasible) {
      let result: Awaited<ReturnType<typeof executeCancelRefundChain>>;
      try {
        result = await executeCancelRefundChain({
          order: {
            id: order.id,
            orderNumber: order.orderNumber,
            status: order.status,
            totalMinor: order.totalMinor,
            currency: order.currency,
            customerEmail: order.customerEmail,
            storeId: order.storeId,
          },
          actor: "shopper",
          note: "pre-shipment self-cancel",
          requestedBy: "system",
          allowAutoProcess: grant.allow,
          degradeReason: grant.reason ?? undefined,
          walletId: order.store.seller?.wallet?.id ?? null,
          // X-1 fix: the strict C1 gate lives INSIDE the chain CAS — the route-level
          // c1GatePasses read above is stale by the time the chain runs (multiple
          // DB round-trips for grant + feasibility). A concurrent seller fulfil
          // moves the order to `processing`; this CAS then loses and the buyer is
          // routed to the seller-review request path instead of receiving an
          // instant auto-refund on an already-packed order (live-confirmed race).
          casStatuses: ["paid"],
          requireUnfulfilled: true,
        });
      } catch (e) {
        // 3-stage regression fix (S3-F1): under a concurrent-cancel convoy the
        // interactive transaction can still expire (P2028) even with the
        // extended budget — surface a GRACEFUL conflict (the DB state is safe;
        // a rival may have completed the cancel) instead of a raw 500 with no
        // request created.
        // S3-F2: the same convoy can also exhaust the connection pool's wait
        // budget before the chain even opens its transaction (P2024), or fail
        // to open the transaction at all (P2028 "Unable to start a transaction
        // in the given time." — the message does NOT contain the code, hence
        // the shared code-aware helper). Same graceful conflict, same reason.
        if (isTransientDbError(e)) {
          throw new ApiError(
            409,
            "CANCEL_IN_FLIGHT",
            "Another cancellation attempt for this order is still completing — refresh your order to see its current state"
          );
        }
        throw e;
      }

      if (result.cancelled) {
        await logActivity({
          actorType: "shopper",
          actorId: me.id,
          actorLabel: me.email,
          action: "order.self_cancelled",
          entityType: "order",
          entityId: order.id,
          meta: {
            orderNumber: order.orderNumber,
            refundId: result.refundId,
            refundStatus: result.refundStatus,
            degradedReason: result.degradedReason,
          },
        });
        // Buyer + seller best-effort notifications (log rows only).
        await notify({
          event: "order.cancelled",
          channel: "email",
          recipient: order.customerEmail,
          subject: `Order ${order.orderNumber} cancelled — refund ${result.refundStatus === "processed" ? "processed" : "pending admin processing"}`,
          dedupKey: `self_cancel:${order.id}`,
        }).catch(() => undefined);
        if (order.store.seller?.email) {
          await notify({
            event: "order.cancelled",
            channel: "email",
            recipient: order.store.seller.email,
            subject: `Order ${order.orderNumber} cancelled by the buyer (pre-packing)`,
            dedupKey: `self_cancel_seller:${order.id}`,
          }).catch(() => undefined);
        }

        return ok({
          outcome: "cancelled",
          orderNumber: order.orderNumber,
          status: "cancelled",
          refund:
            result.refundId != null
              ? {
                  id: result.refundId,
                  status: result.refundStatus,
                  amountMinor: order.totalMinor,
                  degraded: result.degradedReason != null,
                  degradedReason: result.degradedReason,
                }
              : null,
        });
      }
      // CAS lost — a seller transition won the race. Re-read and route by the
      // new status (falls through to C4a/C4b below with fresh data).
      const fresh = await db.order.findUnique({
        where: { id: order.id },
        include: { shipment: { select: { status: true } } },
      });
      if (fresh) {
        order.status = fresh.status;
        order.fulfilledAt = fresh.fulfilledAt;
        order.shipment = fresh.shipment;
      }
    }
    } // end S3-F3 leader path (feasibility + chain run by the elected leader only)
  }

  // ==========================================================================
  // PATH 2 — C4b missed-fulfilment admin path (committed-then-stalled orders).
  // eligibleForAdminCancel is timestamp-pure: now ≥ cancelEligibleAt (anchored
  // to payment, immune to every seller action) ∧ collectedAt IS NULL ∧ status
  // ∈ {paid, processing, shipped}. No seller approval — the request lands in
  // the Admin Cancellation Queue. NO automatic refund at any point.
  // ==========================================================================
  const adminEligible = eligibleForAdminCancel(
    { status: order.status, cancelEligibleAt: order.cancelEligibleAt, collectedAt: order.collectedAt },
    now
  );

  if (adminEligible) {
    // X-2/C-03 fix: the duplicate guard + create are serialized on the order
    // row — two concurrent submits can no longer both pass the stale
    // open-request pre-read and create duplicate `admin_review` rows.
    const created = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
      const open = await tx.returnRequest.findFirst({
        where: { orderId: order.id, status: { in: OPEN_REQUEST_STATUSES } },
        select: { id: true },
      });
      if (open) return null;
      return tx.returnRequest.create({
        data: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          storeId: order.storeId,
          shopperId: me.id,
          type: "cancel",
          reason: "Order delayed — seller missed the fulfilment deadline (buyer-initiated cancellation)",
          status: "admin_review",
          responseDueAt: null, // no seller SLA — the admin queue owns it
          messages: {
            create: {
              senderType: "shopper",
              senderName: me.fullName || me.email,
              body: "Order delayed — seller missed the fulfilment deadline (buyer-initiated cancellation)",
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
      action: "order.missed_fulfilment_cancel",
      entityType: "return_request",
      entityId: created.id,
      meta: { orderNumber: order.orderNumber, cancelEligibleAt: order.cancelEligibleAt?.toISOString() },
    });
    return ok({
      outcome: "admin_review",
      orderNumber: order.orderNumber,
      status: order.status,
      request: { id: created.id, type: "cancel", status: "admin_review" },
    });
  }

  // ==========================================================================
  // PATH 3 — C4a seller-review cancellation request (post-fulfilment, within
  // the normal window). The existing seller respond machinery takes over.
  // ==========================================================================
  if (!["paid", "processing", "shipped"].includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", `Cancellation is not available for orders in status '${order.status}'`);
  }

  const responseDueAt = new Date(Date.now() + SELLER_RESPONSE_SLA_HOURS * 3_600_000);
  // X-2/C-03 fix: same order-row serialization as the C4b path above.
  const created = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${order.id} FOR UPDATE`;
    const open = await tx.returnRequest.findFirst({
      where: { orderId: order.id, status: { in: OPEN_REQUEST_STATUSES } },
      select: { id: true },
    });
    if (open) return null;
    return tx.returnRequest.create({
      data: {
        orderId: order.id,
        orderNumber: order.orderNumber,
        storeId: order.storeId,
        shopperId: me.id,
        type: "cancel",
        reason: "Buyer cancellation request (order already processed)",
        status: "requested",
        responseDueAt,
        messages: {
          create: {
            senderType: "shopper",
            senderName: me.fullName || me.email,
            body: "Buyer cancellation request (order already processed)",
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
    action: "order.cancel_requested",
    entityType: "return_request",
    entityId: created.id,
    meta: { orderNumber: order.orderNumber },
  });
  if (order.store.seller?.email) {
    await notify({
      event: "cancel.requested",
      channel: "email",
      recipient: order.store.seller.email,
      subject: `Cancellation request for order ${order.orderNumber}`,
      dedupKey: `cancel_requested:${created.id}`,
    }).catch(() => undefined);
  }

  return ok({
    outcome: "seller_review",
    orderNumber: order.orderNumber,
    status: order.status,
    request: { id: created.id, type: "cancel", status: "requested" },
    autoRefundBlocked: c1GatePasses ? "wallet_shortfall" : undefined,
  });
});
