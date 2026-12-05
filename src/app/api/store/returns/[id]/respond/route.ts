import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity, notify } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";

// ============================================================================
// POST /api/store/returns/[id]/respond (requireActiveSellerStore)
// Seller acts on a return/exchange request (Phase 4-A: SELLER-MANAGED):
//   {action: "approve"|"reject"|"request_info"|"resolve", note?: string}
// approve/reject resolve the request; request_info flips to info_requested
// (conversation continues); resolve closes an approved request after the
// buyer's item is exchanged/returned. Money NEVER moves here — when a refund
// is due, the seller files a refund request (existing admin-gated flow).
// Escalated requests are admin territory (409 here).
// ============================================================================
const ACTIONS = ["approve", "reject", "request_info", "resolve"] as const;
type Action = (typeof ACTIONS)[number];

const NEXT_STATUS: Record<Action, string> = {
  approve: "approved",
  reject: "rejected",
  request_info: "info_requested",
  resolve: "resolved",
};

export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as { action?: string; note?: string };

  const action = String(body.action ?? "") as Action;
  if (!ACTIONS.includes(action)) throw new ApiError(400, "VALIDATION", `action must be one of: ${ACTIONS.join(", ")}`);
  const note = String(body.note ?? "").trim();
  if ((action === "reject" || action === "resolve") && note.length < 4) {
    throw new ApiError(400, "VALIDATION", "A short explanation is required when rejecting or resolving");
  }

  const rr = await db.returnRequest.findUnique({
    where: { id },
    select: { id: true, storeId: true, status: true, orderNumber: true, shopperId: true, respondedAt: true, escalatedAt: true },
  });
  if (!rr || rr.storeId !== store.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (rr.escalatedAt || rr.status === "escalated") {
    throw new ApiError(409, "ESCALATED", "This request is with platform mediation — await admin resolution");
  }
  if (["resolved", "rejected", "cancelled"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `This request is already '${rr.status}'`);
  }
  if (action === "resolve" && rr.status !== "approved") {
    throw new ApiError(409, "STATE_INVALID", "Only approved requests can be resolved");
  }

  const now = new Date();
  const isFinal = action === "approve" || action === "reject" || action === "resolve";
  const updated = await db.$transaction(async (tx) => {
    await tx.returnRequest.update({
      where: { id },
      data: {
        status: NEXT_STATUS[action],
        resolutionNote: isFinal ? note : rr.status === "requested" && action === "request_info" ? note || null : undefined,
        respondedAt: rr.respondedAt ?? now,
        resolvedAt: action === "approve" || action === "reject" || action === "resolve" ? now : null,
      },
    });
    if (note) {
      await tx.returnMessage.create({
        data: {
          returnRequestId: rr.id,
          senderType: "seller",
          senderName: me.displayName || me.fullName,
          body: note,
        },
      });
    }
    return tx.returnRequest.findUnique({ where: { id } });
  });

  const buyer = await db.shopperUser.findUnique({ where: { id: rr.shopperId }, select: { email: true } });
  if (buyer) {
    await notify({
      event: `return.${action}`,
      channel: "email",
      recipient: buyer.email,
      subject: `Your ${rr.orderNumber} return request: ${NEXT_STATUS[action].replace("_", " ")}`,
      dedupKey: `return_${action}:${rr.id}`,
    }).catch(() => undefined);
  }
  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: `return.${action}`,
    entityType: "return_request",
    entityId: rr.id,
    meta: { orderNumber: rr.orderNumber, status: updated?.status },
  });
  return ok({ id: rr.id, status: updated?.status });
});
