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

  await db.returnRequest.update({ where: { id }, data: { status: "cancelled", resolvedAt: new Date(), resolutionNote: "Cancelled by buyer" } });
  return ok({ status: "cancelled" });
});
