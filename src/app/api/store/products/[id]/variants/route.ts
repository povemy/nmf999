import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { bustPublicCacheSafe, PUBLIC_CACHE_TAGS } from "@/lib/public-cache";
import { ownProduct, recomputePrice } from "../../helpers";
import type { SellerVariantCreateBody, SellerProductVariant } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/store/products/[id]/variants — add a variant.
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const product = await ownProduct(store.id, id);
  const body = (await req.json().catch(() => ({}))) as SellerVariantCreateBody;

  // 3-stage audit fix (M1-5): strict integer + RM1M cap — matches the
  // pricing/preview + admin wallet-adjust policy (a float silently rounded
  // and an unbounded price × qty could exceed safe-integer assumptions).
  const priceMinor = Number(body.priceMinor);
  if (!Number.isSafeInteger(priceMinor) || priceMinor < 0 || priceMinor > 100_000_000) {
    throw new ApiError(400, "VALIDATION", "priceMinor must be an integer between 0 and 100,000,000 (RM 1,000,000.00)");
  }

  const variant = await db.productVariant.create({
    data: {
      productId: product.id,
      name: body.name ? String(body.name) : "Default",
      optionName: body.optionName != null ? String(body.optionName) : null,
      optionValue: body.optionValue != null ? String(body.optionValue) : null,
      priceMinor,
      compareAtPriceMinor: body.compareAtPriceMinor != null ? Math.max(0, Math.round(Number(body.compareAtPriceMinor))) : null,
      stock: Math.max(0, Math.round(Number(body.stock ?? 0)) || 0),
      lowStockThreshold: body.lowStockThreshold != null ? Math.max(0, Math.round(Number(body.lowStockThreshold))) : 5,
      sku: body.sku != null ? String(body.sku) : null,
    },
  });

  // Keep product.priceMinor = cheapest active variant.
  const all = await db.productVariant.findMany({ where: { productId: product.id } });
  const price = recomputePrice(all);
  if (price !== product.priceMinor) {
    await db.product.update({ where: { id: product.id }, data: { priceMinor: price } });
  }

  // PART 2 / P2-CHG-A5 (invalidation gap fix): a new variant changes the
  // product's price/stock surface served by the pub:products / pub:market
  // cached loaders — bust AFTER the committed writes (the 45 s TTL was the
  // only previous safety net). Same tag set as PATCH /api/store/products/[id].
  bustPublicCacheSafe(PUBLIC_CACHE_TAGS.products, PUBLIC_CACHE_TAGS.market);

  const payload: SellerProductVariant = {
    id: variant.id,
    productId: variant.productId,
    name: variant.name,
    optionName: variant.optionName,
    optionValue: variant.optionValue,
    priceMinor: variant.priceMinor,
    compareAtPriceMinor: variant.compareAtPriceMinor,
    stock: variant.stock,
    moq: variant.moq,
    lowStockThreshold: variant.lowStockThreshold,
    sku: variant.sku,
    isActive: variant.isActive,
    imageUrl: variant.imageUrl,
    sourceModelId: variant.sourceModelId,
    createdAt: variant.createdAt.toISOString(),
    updatedAt: variant.updatedAt.toISOString(),
  };
  return ok(payload, { status: 201 });
});
