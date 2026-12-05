import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody, str, optNum, optDate, optBool } from "@/app/api/admin/_helpers";
import { toJson } from "@/lib/json";

// PATCH  /api/admin/fee-campaigns/[id] — edit (campaigns.manage). Orders already
// priced under this campaign keep their frozen snapshots — edits affect NEW
// orders only (campaign trace is frozen per order at checkout).
// DELETE /api/admin/fee-campaigns/[id] — soft-disable (isActive=false). The
// row is retained for audit/reporting; hard deletes would orphan Order traces.
export const PATCH = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("campaigns.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  const existing = await db.feeCampaign.findUnique({ where: { id } });
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Campaign not found");

  const data: Record<string, unknown> = {};
  if (str(body, "name")) data.name = str(body, "name");
  if ("description" in body) data.description = str(body, "description") ?? null;
  const startsAt = optDate(body, "startsAt");
  const endsAt = optDate(body, "endsAt");
  if (startsAt) data.startsAt = startsAt;
  if (endsAt) data.endsAt = endsAt;
  if (optNum(body, "feeCapMinor") != null) {
    const cap = Math.round(optNum(body, "feeCapMinor")!);
    if (cap <= 0 || cap > 100_000) throw new ApiError(400, "VALIDATION", "feeCapMinor must be RM0.01–RM1,000");
    data.feeCapMinor = cap;
  }
  if (str(body, "sellerGroup") === "sellers" || str(body, "sellerGroup") === "all") data.sellerGroup = str(body, "sellerGroup");
  if (Array.isArray(body.sellerIds)) data.sellerIdsJson = toJson(body.sellerIds.filter((x: unknown): x is string => typeof x === "string"));
  if (Array.isArray(body.categoryIds)) data.categoryIdsJson = toJson(body.categoryIds.filter((x: unknown): x is string => typeof x === "string"));
  const isActive = optBool(body, "isActive");
  if (isActive != null) data.isActive = isActive;

  const finalStart = (data.startsAt as Date | undefined) ?? existing.startsAt;
  const finalEnd = (data.endsAt as Date | undefined) ?? existing.endsAt;
  if (finalEnd <= finalStart) throw new ApiError(400, "VALIDATION", "endsAt must be after startsAt");

  const updated = await db.feeCampaign.update({ where: { id }, data });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_campaign.update",
    entityType: "fee_campaign",
    entityId: id,
    before: { name: existing.name, startsAt: existing.startsAt, endsAt: existing.endsAt, feeCapMinor: existing.feeCapMinor, isActive: existing.isActive },
    after: data,
  });
  return ok({ id: updated.id });
});

export const DELETE = handle(async (_req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("campaigns.manage");
  const { id } = await ctx.params;
  const existing = await db.feeCampaign.findUnique({ where: { id } });
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Campaign not found");
  await db.feeCampaign.update({ where: { id }, data: { isActive: false, status: "disabled" } });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_campaign.disable",
    entityType: "fee_campaign",
    entityId: id,
    before: { name: existing.name, isActive: true },
    after: { isActive: false },
  });
  return ok({ disabled: true });
});
