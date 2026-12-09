import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireAdmin, requireCap } from "@/lib/auth";
import { readBody, reqStr, optNum, str, optDate } from "@/app/api/admin/_helpers";
import { toJson } from "@/lib/json";

// ============================================================================
// FEE CAMPAIGNS — "NOMOFEE RM1 DAYS" (Black Friday, 11.11, 12.12, Ramadan…).
// GET  /api/admin/fee-campaigns   — list + per-campaign reporting (requireAdmin)
// POST /api/admin/fee-campaigns   — create (campaigns.manage)
// During an active eligible window the platform fee per qualifying seller
// order is CAPPED at feeCapMinor. PSP charges are never discounted. The
// standard progressive config is untouched — the cap applies at calculation.
// ============================================================================

function parseIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string" && x.length > 0);
}

export const GET = handle(async (req: NextRequest) => {
  await requireAdmin();
  const url = new URL(req.url);
  const includeReport = url.searchParams.get("report") !== "0";

  const rows = await db.feeCampaign.findMany({ orderBy: { startsAt: "desc" } });
  const now = new Date();

  const campaigns = await Promise.all(
    rows.map(async (r) => {
      const report = includeReport
        ? {
            qualifyingOrders: await db.order.count({ where: { feeCampaignId: r.id } }),
            // 2026-12-11 audit fix: this used to sum Order.subtotalMinor (order
            // VOLUME) under a field named "platformFeesChargedMinor" — a
            // mislabel. The actual platform fees charged live on the frozen
            // per-item snapshots (OrderItem.commissionMinor), summed here.
            platformFeesChargedMinor: await db.orderItem.aggregate({
              where: { order: { feeCampaignId: r.id } },
              _sum: { commissionMinor: true },
            }).then((a) => a._sum.commissionMinor ?? 0),
            totalSavingsMinor: await db.order.aggregate({
              where: { feeCampaignId: r.id },
              _sum: { campaignSavingsMinor: true },
            }).then((a) => a._sum.campaignSavingsMinor ?? 0),
          }
        : null;
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        startsAt: r.startsAt,
        endsAt: r.endsAt,
        timezone: r.timezone,
        feeCapMinor: r.feeCapMinor,
        sellerGroup: r.sellerGroup,
        sellerIds: parseIds(JSON.parse(r.sellerIdsJson || "[]")),
        categoryIds: parseIds(JSON.parse(r.categoryIdsJson || "[]")),
        status: r.isActive ? (r.startsAt <= now && r.endsAt > now ? "active" : r.endsAt <= now ? "expired" : "scheduled") : "disabled",
        isActive: r.isActive,
        createdByEmail: r.createdByEmail,
        createdAt: r.createdAt,
        report,
      };
    })
  );
  return ok({ campaigns, now: now.toISOString() });
});

export const POST = handle(async (req: NextRequest) => {
  const admin = await requireCap("campaigns.manage");
  const body = await readBody(req);

  const name = reqStr(body, "name");
  const description = str(body, "description") ?? null;
  const startsAt = optDate(body, "startsAt");
  const endsAt = optDate(body, "endsAt");
  if (!startsAt || !endsAt) throw new ApiError(400, "VALIDATION", "startsAt and endsAt are required");
  if (endsAt <= startsAt) throw new ApiError(400, "VALIDATION", "endsAt must be after startsAt");
  const feeCapMinor = Math.round(optNum(body, "feeCapMinor") ?? 100);
  if (feeCapMinor <= 0 || feeCapMinor > 100_000) throw new ApiError(400, "VALIDATION", "feeCapMinor must be RM0.01–RM1,000");
  const sellerGroup = str(body, "sellerGroup") === "sellers" ? "sellers" : "all";
  const sellerIds = parseIds(body.sellerIds);
  const categoryIds = parseIds(body.categoryIds);
  const timezone = str(body, "timezone") ?? "Asia/Kuala_Lumpur";

  const created = await db.feeCampaign.create({
    data: {
      name,
      description,
      startsAt,
      endsAt,
      timezone,
      feeCapMinor,
      sellerGroup,
      sellerIdsJson: toJson(sellerIds),
      categoryIdsJson: toJson(categoryIds),
      status: "scheduled",
      isActive: true,
      createdByEmail: admin.email,
    },
  });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_campaign.create",
    entityType: "fee_campaign",
    entityId: created.id,
    after: { name, startsAt, endsAt, feeCapMinor, sellerGroup, sellerIds, categoryIds },
  });
  return ok({ id: created.id });
});
