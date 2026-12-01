import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { getSession } from "@/lib/auth";
import { rateLimit, rateLimitKey, clientIp } from "@/lib/rate-limit";
import { computePricing, computeGroupPricing } from "../pricing";
import { computeOrderCommissions } from "@/lib/commission";
import { buildVoucherOutcomes, applyVoucherOutcomesToGroups, type VoucherEntryInput } from "@/lib/vouchers";
import type { QuoteBody, QuoteData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/checkout/quote
//  • {storeSlug, items, ...}          → LEGACY single-store quote (kept for compatibility)
//  • {items, couponCode?, ...}        → multi-seller quote: one section per store,
//    per-store shipping + coupon rules, ONE aggregated total (the buyer pays once).
//  • + vouchers?: [{storeId, userVoucherId}] → Task 10-b claimable vouchers,
//    validated per seller group (verdict engine in @/lib/vouchers). A valid
//    discount voucher adds to the group discount (capped at the subtotal); a
//    freeshipping voucher zeroes that group's parcel cost. Nothing is marked
//    used here — redemption happens atomically at /api/checkout/create.
export const POST = handle(async (req: Request) => {
  // SECURITY_AUDIT F-06: this route was an UNTHROTTLED coupon oracle — the
  // audit's live probe confirmed dictionary coupon guessing at zero cost.
  // 60 quotes/min/IP still fits the interactive checkout (re-quote fires on
  // cart/shipping/coupon/voucher changes) while making bulk code guessing
  // ~4 orders of magnitude slower than the known 3-24 char key space.
  rateLimit(req, "checkout-quote", 60);
  const body = (await req.json().catch(() => ({}))) as QuoteBody & Record<string, unknown>;
  const voucherEntries = Array.isArray(body.vouchers)
    ? (body.vouchers as VoucherEntryInput[]).filter((e) => e && typeof e === "object")
    : [];
  // Vouchers live in the shopper's wallet — resolve the optional session, but
  // guest quotes (no vouchers) keep working exactly as before. SECURITY_AUDIT
  // F-12: a couponCode is also a reason to resolve the session — signed-in
  // buyers get the per-customer coupon limit enforced in the PREVIEW too.
  const needSession = voucherEntries.length > 0 || body.couponCode != null;
  const sess = needSession ? await getSession() : null;
  const shopperId = sess?.userType === "shopper" ? sess.userId : null;
  // F-12 preview email: the per-customer coupon count needs the account's
  // email (guest quotes have no verified email — enforcement lands at
  // checkout-create, which binds the OTP-verified guest email).
  const couponEmail = shopperId && body.couponCode != null
    ? (await db.shopperUser.findUnique({ where: { id: shopperId }, select: { email: true } }))?.email ?? null
    : null;
  // SECURITY_AUDIT F-06 (second layer): every INVALID coupon attempt burns a
  // per-IP failure token — 10 misses/min/IP and the oracle goes dark for that
  // client (valid codes never consume tokens; honest typo users stay clear).
  const couponAttempted = body.couponCode != null && String(body.couponCode).trim() !== "";

  // ------------------------------------------------------------------ legacy single-store
  const storeSlug = String(body.storeSlug ?? "");
  if (storeSlug) {
    // C1.3 defense-in-depth (V-F7 fix): the legacy single-store quote 404s for
    // a live store whose seller is not admin-approved — the multi-seller path
    // already fails closed in computeGroupPricing (VARIANT_INVALID/
    // STORE_UNAVAILABLE), so the legacy branch must not be the weaker tier.
    // computePricing/priceItems is only reachable from this validated store.
    const store = await db.store.findFirst({
      where: { slug: storeSlug, status: "live", seller: { is: { status: "active" } } },
    });
    if (!store) throw new ApiError(404, "STORE_NOT_FOUND", "Store not found");

    const pricing = await computePricing({
      storeId: store.id,
      items: (body.items ?? []) as { variantId: string; qty: number }[],
      couponCode: body.couponCode != null ? String(body.couponCode) : null,
      shippingRateId: body.shippingRateId != null ? String(body.shippingRateId) : null,
      state: body.state != null ? String(body.state) : null,
      customerEmail: couponEmail,
    });
    // F-06: invalid coupon attempts consume per-IP failure tokens.
    if (couponAttempted && !pricing.coupon.valid) rateLimitKey(clientIp(req), "quote-coupon-fail", 10);

    // Optional voucher on the single store group (legacy checkout).
    const outcomes = await buildVoucherOutcomes({
      entries: voucherEntries.length > 0 ? voucherEntries : body.userVoucherId ? [{ storeId: store.id, userVoucherId: String(body.userVoucherId) }] : [],
      shopperId,
      groups: [{ storeId: store.id, subtotalMinor: pricing.subtotalMinor }],
      addressState: body.state != null ? String(body.state) : null,
    });
    const applied = applyVoucherOutcomesToGroups(
      [{ storeId: store.id, subtotalMinor: pricing.subtotalMinor, discountMinor: pricing.discountMinor, shippingMinor: pricing.shippingMinor, totalMinor: pricing.totalMinor }],
      outcomes
    );
    const g = applied.groups[0];
    const voucherOutcome = outcomes[0] ?? null;

    const seller = store.sellerId
      ? await db.seller.findUnique({ where: { id: store.sellerId }, select: { id: true } })
      : null;
    let commissionPreviewMinor = 0;
    if (seller) {
      const comm = await computeOrderCommissions({
        sellerId: seller.id,
        items: pricing.lines.map((l) => ({
          productId: l.productId,
          categoryId: l.categoryId,
          title: l.title,
          variantLabel: l.variantLabel,
          unitPriceMinor: l.unitPriceMinor,
          qty: l.qty,
        })),
        orderDiscountMinor: g.discountMinor,
        shippingMinorTotal: g.shippingMinor,
      });
      commissionPreviewMinor = comm.items.reduce((s, i) => s + i.percentPartMinor, 0);
    }

    const payload: QuoteData = {
      subtotalMinor: pricing.subtotalMinor,
      discountMinor: g.discountMinor,
      shippingMinor: g.shippingMinor,
      totalMinor: g.totalMinor,
      shippingRateId: pricing.shippingRateId,
      coupon: pricing.coupon.valid
        ? { code: pricing.coupon.code, valid: true, discountMinor: pricing.coupon.discountMinor, freeShip: pricing.coupon.freeShip }
        : { code: pricing.coupon.code, valid: false, reason: pricing.coupon.reason ?? "Invalid coupon" },
      voucher: voucherOutcome,
      items: pricing.lines.map((l) => ({
        title: l.title,
        variantLabel: l.variantLabel,
        qty: l.qty,
        unitPriceMinor: l.unitPriceMinor,
        lineTotalMinor: l.lineTotalMinor,
        stock: l.stock,
        moq: l.moq,
      })),
      shippingOptions: pricing.shippingOptions,
      commissionPreviewMinor,
    };
    return ok(payload);
  }

  // ------------------------------------------------------------------ multi-seller quote
  const pricing = await computeGroupPricing({
    items: (body.items ?? []) as { variantId: string; qty: number }[],
    couponCode: body.couponCode != null ? String(body.couponCode) : null,
    shippingRateId: body.shippingRateId != null ? String(body.shippingRateId) : null,
    state: body.state != null ? String(body.state) : null,
    customerEmail: couponEmail,
  });
  // F-06: invalid coupon attempts consume per-IP failure tokens (multi-seller
  // branch — same rule as the legacy branch above).
  if (couponAttempted && !pricing.coupon.valid) rateLimitKey(clientIp(req), "quote-coupon-fail", 10);

  // Per-group voucher verdicts → adjusted group + aggregate totals.
  const outcomes = await buildVoucherOutcomes({
    entries: voucherEntries,
    shopperId,
    groups: pricing.groups.map((g) => ({ storeId: g.storeId, subtotalMinor: g.subtotalMinor })),
    addressState: body.state != null ? String(body.state) : null,
  });
  const applied = applyVoucherOutcomesToGroups(pricing.groups, outcomes);
  const outcomeByStore = new Map(outcomes.map((o) => [o.storeId, o]));

  const payload: QuoteData = {
    subtotalMinor: applied.totals.subtotalMinor,
    discountMinor: applied.totals.discountMinor,
    shippingMinor: applied.totals.shippingMinor,
    totalMinor: applied.totals.totalMinor,
    shippingRateId: pricing.shippingRateId,
    coupon: pricing.coupon.valid
      ? { code: pricing.coupon.code, valid: true, discountMinor: pricing.coupon.discountMinor, freeShip: pricing.coupon.freeShip }
      : { code: pricing.coupon.code, valid: false, reason: pricing.coupon.reason ?? "Invalid coupon" },
    items: pricing.items.map((l) => ({
      title: l.title,
      variantLabel: l.variantLabel,
      qty: l.qty,
      unitPriceMinor: l.unitPriceMinor,
      lineTotalMinor: l.lineTotalMinor,
      stock: l.stock,
      moq: l.moq,
      storeId: l.storeId,
      storeSlug: l.storeSlug,
      storeName: l.storeName,
    })),
    groups: applied.groups.map((g) => ({
      storeId: g.storeId,
      storeSlug: g.storeSlug,
      storeName: g.storeName,
      subtotalMinor: g.subtotalMinor,
      discountMinor: g.discountMinor,
      shippingMinor: g.shippingMinor,
      totalMinor: g.totalMinor,
      itemCount: g.lines.length,
      couponApplied: g.coupon.valid,
      voucher: outcomeByStore.get(g.storeId) ?? null,
    })),
    shippingOptions: pricing.shippingOptions,
  };
  return ok(payload);
});
