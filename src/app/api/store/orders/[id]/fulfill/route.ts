import { db } from "@/lib/db";
import { handle, ok, ApiError, transitionOrder, logActivity } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import type { FulfillData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/store/orders/[id]/fulfill — paid → processing (+fulfilledAt).
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;

  const order = await db.order.findFirst({ where: { OR: [{ id }, { orderNumber: id }], storeId: store.id } });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");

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

  await transitionOrder({
    orderId: order.id,
    toStatus: "processing",
    actor: "seller",
    note: `Fulfilled by ${me.displayName}`,
    timestamps: { fulfilledAt: new Date() },
  });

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
  // non-null here because transitionOrder just stamped it above.
  const payload: FulfillData = {
    id: fresh!.id,
    status: fresh!.status,
    fulfilledAt: fresh!.fulfilledAt ? fresh!.fulfilledAt.toISOString() : null,
  } as FulfillData;
  return ok(payload);
});
