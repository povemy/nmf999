import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { bustPublicCacheSafe, PUBLIC_CACHE_TAGS } from "@/lib/public-cache";
import type { SellerPagePublishData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/store/pages/[id]/publish — draft becomes the published version.
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const page = await db.cmsPage.findFirst({ where: { id, storeId: store.id } });
  if (!page) throw new ApiError(404, "NOT_FOUND", "Page not found");

  const updated = await db.cmsPage.update({
    where: { id: page.id },
    data: {
      publishedJson: page.draftJson,
      publishedVersion: page.draftVersion,
      hasUnpublished: false,
    },
  });

  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: "store.page.published",
    entityType: "cms_page",
    entityId: page.id,
    meta: { slug: page.slug, publishedVersion: updated.publishedVersion },
  });

  // PART 2 / P2-CHG-A5 (invalidation gap fix): the storefront home loader
  // (sf-home, tags stores+market) serves this page's publishedJson — bust
  // after the committed publish (previously the 45 s TTL was the only safety
  // net, so a fresh publish could serve stale up to the TTL).
  bustPublicCacheSafe(PUBLIC_CACHE_TAGS.stores, PUBLIC_CACHE_TAGS.market);

  const payload: SellerPagePublishData = {
    id: updated.id,
    slug: updated.slug,
    publishedVersion: updated.publishedVersion,
    hasUnpublished: updated.hasUnpublished,
  };
  return ok(payload);
});
