import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { assertNoCancellationFreeze, casTransition, stampFulfilmentDueAt } from "@/lib/fulfilment-guards";
import type { FulfillData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/store/orders/[id]/fulfill — paid → processing (+fulfilledAt).
//
// FULFILMENT COMMITMENT POLICY (2026-12-12 build): the transition is now
// CAS-guarded (race-safe against the buyer's C1 self-cancel claim) and
// stamped with the seller's public 1-working-day clock (Order.fulfilmentDueAt
// = WD+N(fulfilledAt), immutable-once-written — min() with shippedAt closes
// the skip-Processing loophole). While a missed-fulfilment cancellation
// request is in admin_review, this route is FROZEN (409
// CANCELLATION_UNDER_REVIEW, edge H) — no seller action can bypass the
// buyer's protection. The buyer's instant-cancel lock semantics are
// unchanged (they lose instant cancel the moment this succeeds — the §1
// commitment dialog in the seller UI is the disclosure).
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;

  const order = await db.order.findFirst({ where: { OR: [{ id }, { orderNumber: id }], storeId: store.id } });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");

  // Edge H freeze FIRST — an admin-review cancellation request freezes the
  // order for ALL seller actions, including the idempotent re-click path
  // below (the seller learns the order is under review instead of a silent
  // no-op while the buyer's protection is engaged).
  await assertNoCancellationFreeze(order.id);

  // Idempotent no-op when already fulfilled (seller feedback 2026-12-06):
  // repeated POSTs used to append duplicate "processing → processing" rows to
  // the status history. Return the current state untouched instead.
  if (order.status === "processing") {
    const payload: FulfillData = {
      id: order.id,
      status: order.status,
      fulfilledAt: order.fulfilledAt ? order.fulfilledAt.toISOString() : null,
    } as FulfillData;
    return ok(payload);
  }
  if (order.status !== "paid") {
    throw new ApiError(409, "INVALID_STATUS", `Cannot fulfill order in status '${order.status}'`);
  }

  const now = new Date();
  // CAS: paid → processing. A concurrent buyer self-cancel (also CAS) or
  // another seller action that moved the order makes count 0 — answer from
  // the fresh state instead of overwriting it.
  const newStatus = await casTransition({
    orderId: order.id,
    fromStatuses: ["paid"],
    toStatus: "processing",
    actor: "seller",
    note: `Fulfilled by ${me.displayName}`,
    timestamps: { fulfilledAt: now },
  });
  if (newStatus == null) {
    const fresh = await db.order.findUnique({ where: { id: order.id }, select: { status: true } });
    if (fresh?.status === "cancelled") {
      throw new ApiError(409, "ORDER_CANCELLED", "The buyer cancelled this order while you were packing it — refresh your order list");
    }
    throw new ApiError(409, "INVALID_STATUS", `Order moved to '${fresh?.status ?? "unknown"}' — refresh and try again`);
  }

  // The seller's public commitment clock (write-once; skip-Processing closes
  // via min(fulfilledAt, shippedAt) in the ship route too).
  await stampFulfilmentDueAt(order.id);

  const fresh = await db.order.findUnique({ where: { id: order.id } });
  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: "order.fulfilled",
    entityType: "order",
    entityId: order.id,
    meta: { orderNumber: order.orderNumber },
  });

  // fulfilledAt: Date | null on the Prisma row vs contract string — always
  // non-null here because the CAS transition just stamped it above.
  const payload: FulfillData = {
    id: fresh!.id,
    status: fresh!.status,
    fulfilledAt: fresh!.fulfilledAt ? fresh!.fulfilledAt.toISOString() : null,
  } as FulfillData;
  return ok(payload);
});
