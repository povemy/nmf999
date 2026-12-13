import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// POST /api/me/returns/[id]/cancel — buyer withdraws their own request.
// Only possible before seller resolution and while not escalated.
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const me = await requireShopper();
  const { id } = await ctx.params;

  const rr = await db.returnRequest.findUnique({ where: { id }, select: { id: true, shopperId: true, status: true } });
  if (!rr || rr.shopperId !== me.id) throw new ApiError(404, "NOT_FOUND", "Return request not found");
  if (!["requested", "info_requested"].includes(rr.status)) {
    throw new ApiError(409, "STATE_INVALID", `Cannot cancel a request in status '${rr.status}'`);
  }

  // T-12 fix: CAS on the read status — a seller approve landing between the
  // read above and this write used to be silently overwritten to `cancelled`
  // (the seller saw "approved", the row said "cancelled").
  const claim = await db.returnRequest.updateMany({
    where: { id, status: { in: ["requested", "info_requested"] } },
    data: { status: "cancelled", resolvedAt: new Date(), resolutionNote: "Cancelled by buyer" },
  });
  if (claim.count === 0) {
    throw new ApiError(409, "STATE_INVALID", "The request changed state — refresh and re-check");
  }
  return ok({ status: "cancelled" });
});
