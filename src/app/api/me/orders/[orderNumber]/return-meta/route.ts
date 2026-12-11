import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { getBoolSetting } from "@/lib/setting-read";
import { REASON_CODES, evaluateReturnWindow, getReturnWindowDays } from "@/lib/returns-policy";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/me/orders/[orderNumber]/return-meta — everything the buyer's
// return/exchange dialog needs in ONE read (2026-12-12 build):
//   • the window verdict (in/out + deadline + anchor source)
//   • the six-code reason list with availability + why-not flags (the SERVER
//     computes availability from settings + product gates; the client only
//     renders — the POST route re-validates everything)
//   • serial-evidence requirement for the order's products
//   • exchange support: single-line verdict + same-price active replacement
//     variants for the ordered product (OD-3/OD-11 guards are server-side;
//     this list is the client's pick list)
// ============================================================================

export const GET = handle(async (_req: Request, ctx: { params: Promise<{ orderNumber: string }> }) => {
  const me = await requireShopper();
  const { orderNumber } = await ctx.params;

  const order = await db.order.findFirst({
    where: { orderNumber: orderNumber.trim().toUpperCase(), shopperId: me.id },
    select: {
      id: true, orderNumber: true, status: true, deliveredAt: true, receivedAt: true, shippedAt: true,
      items: {
        select: {
          id: true, productId: true, variantId: true, unitPriceMinor: true,
          product: { select: { allowChangeOfMind: true, requiresSerialEvidence: true } },
        },
      },
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");

  const windowDays = await getReturnWindowDays();
  const windowEval = evaluateReturnWindow(order, windowDays, new Date());
  const postDelivery = ["delivered", "received", "completed"].includes(order.status);

  const [allowChangeOfMind, allowVariantExchange] = await Promise.all([
    getBoolSetting("returns.allow_change_of_mind", false),
    getBoolSetting("returns.allow_variant_exchange", true),
  ]);
  const allProductsAllowChangeOfMind = order.items.length > 0 && order.items.every((i) => i.product?.allowChangeOfMind === true);
  const requiresSerialEvidence = order.items.some((i) => i.product?.requiresSerialEvidence === true);
  const singleLine = order.items.length === 1;

  // Exchange pick list: same product, same price, active — only for
  // single-line orders (the Phase 1 guard; multi-line shows "contact seller").
  let variants: { id: string; name: string; optionName: string | null; optionValue: string | null; priceMinor: number; isActive: boolean; stock: number }[] = [];
  const line = singleLine ? order.items[0] : null;
  if (line?.productId) {
    const rows = await db.productVariant.findMany({
      where: { productId: line.productId },
      select: { id: true, name: true, optionName: true, optionValue: true, priceMinor: true, isActive: true, stock: true },
      orderBy: { createdAt: "asc" },
    });
    variants = rows.map((v) => ({
      id: v.id,
      name: v.name,
      optionName: v.optionName,
      optionValue: v.optionValue,
      priceMinor: v.priceMinor,
      isActive: v.isActive,
      stock: v.stock,
    }));
  }

  const reasons = REASON_CODES.map((r) => {
    let available = true;
    let unavailableWhy: string | null = null;
    if (r.platformGate === "allow_change_of_mind" && (!allowChangeOfMind || !allProductsAllowChangeOfMind)) {
      available = false;
      unavailableWhy = "Not enabled for this item";
    }
    if (r.platformGate === "allow_variant_exchange" && !allowVariantExchange) {
      available = false;
      unavailableWhy = "Not enabled on the platform";
    }
    return {
      code: r.code,
      label: r.label,
      faultParty: r.faultParty,
      types: r.types,
      available,
      unavailableWhy,
    };
  });

  return ok({
    orderNumber: order.orderNumber,
    status: order.status,
    postDelivery,
    windowDays,
    inWindow: postDelivery && windowEval.inWindow,
    windowDeadline: windowEval.deadline.toISOString(),
    windowAnchorSource: windowEval.anchorSource,
    requiresSerialEvidence,
    singleLine,
    lineUnitPriceMinor: line?.unitPriceMinor ?? null,
    reasons,
    variants,
  });
});
