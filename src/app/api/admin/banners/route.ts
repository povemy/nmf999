import { NextRequest } from "next/server";
import { handle, ok, auditAdmin } from "@/lib/api";
import { requireAdmin, requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { bustPublicCacheSafe, PUBLIC_CACHE_TAGS } from "@/lib/public-cache";
import { readBody, reqStr, str, optNum, optBool } from "@/app/api/admin/_helpers";
import type { AdminBannerRow, BannerCreateBody } from "@/lib/types/api-contract";

/** MarketplaceBanner DB row → contract AdminBannerRow (Dates → ISO strings). */
function serializeBanner(
  b: {
    id: string;
    title: string;
    imageUrl: string;
    linkUrl: string | null;
    sortOrder: number;
    isActive: boolean;
    createdAt: Date;
  }
): AdminBannerRow {
  return {
    id: b.id,
    title: b.title,
    imageUrl: b.imageUrl,
    linkUrl: b.linkUrl,
    sortOrder: b.sortOrder,
    isActive: b.isActive,
    createdAt: b.createdAt.toISOString(),
  };
}

// GET /api/admin/banners
export const GET = handle(async (req: NextRequest) => {
  await requireAdmin();
  const rows = await db.marketplaceBanner.findMany({ orderBy: [{ sortOrder: "asc" }, { createdAt: "desc" }] });
  const data: AdminBannerRow[] = rows.map(serializeBanner);
  return ok(data);
});

// POST /api/admin/banners
export const POST = handle(async (req: NextRequest) => {
  // 2026-12-21 hardening: mutations need a capability, not just any admin.
  const admin = await requireCap("campaigns.manage");
  const body = (await readBody(req)) as BannerCreateBody & Record<string, unknown>;
  const title = reqStr(body, "title", "title");
  const imageUrl = str(body, "imageUrl") ?? "/api/img/banner-new?w=1600&h=520&label=Banner";

  const created = await db.marketplaceBanner.create({
    data: {
      title,
      imageUrl,
      linkUrl: str(body, "linkUrl") ?? null,
      sortOrder: Math.round(optNum(body, "sortOrder") ?? 0),
      isActive: optBool(body, "isActive") ?? true,
    },
  });

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "banner.create",
    entityType: "marketplace_banner",
    entityId: created.id,
    after: { title, imageUrl, linkUrl: created.linkUrl },
  });

  // PART 2 / P2-CHG-A5 (invalidation gap fix): marketplace banners feed the
  // market-home loader (tag pub:market) — bust after the committed create.
  bustPublicCacheSafe(PUBLIC_CACHE_TAGS.market);

  const payload: AdminBannerRow = serializeBanner(created);
  return ok(payload);
});
