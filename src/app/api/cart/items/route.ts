import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { ensureCartForCaller, findCartForCaller, resolveCartCaller, loadAddableVariant, shapeCart } from "../cart";
import { trackAddToCart } from "@/lib/analytics/track";
import type { AddCartItemBody, AddCartItemData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/cart/items {variantId, qty>0} — PHASE 2.2 GUEST CHECKOUT
// RESTORATION: works for signed-in shoppers (account cart, exactly as before)
// AND for unauthenticated visitors (token-keyed guest cart, created lazily on
// this first add — the "sm_cart" cookie is minted by ensureCartForCaller).
// Multi-seller: one cart, many sellers — Option A splits per-seller orders at
// checkout behind ONE platform payment.
export const POST = handle(async (req: Request) => {
  // SLOW-003 fix (browser-audit: add-to-cart 1.26–1.32 s on EVERY call): the
  // route was fully sequential — caller resolution → variant lookup → cart
  // read → write → AWAITED analytics → full cart re-read. The two INDEPENDENT
  // leading DB phases now share one Promise.all: the body is parsed first
  // (pure in-memory), then caller resolution (session + shopper rows; it
  // keeps the exact requireShopper() semantics — invalid/suspended account →
  // the same 401, guests resolve to { shopperId: null }) runs CONCURRENTLY
  // with the variant eligibility lookup (it needs only the body's variant
  // id). The sync validations stay AFTER the await so the historical error
  // precedence is byte-identical: a dead session still answers 401 before
  // any body 400, and a malformed body still answers 400 before the variant
  // gates.
  const body = (await req.json().catch(() => ({}))) as AddCartItemBody;
  const variantId = String(body.variantId ?? "");
  const qty = Math.round(Number(body.qty ?? 1));

  // No variant query for an absent id — the 400 below is the answer, and the
  // error path should not burn a DB round-trip.
  const [{ shopperId: meId }, variant] = await Promise.all([
    resolveCartCaller(),
    variantId ? loadAddableVariant(variantId) : Promise.resolve(null),
  ]);

  if (!variantId) throw new ApiError(400, "VALIDATION", "variantId is required");
  if (!Number.isFinite(qty) || qty <= 0) throw new ApiError(400, "VALIDATION", "qty must be a positive integer");
  if (qty > 99) throw new ApiError(400, "VALIDATION", "qty cannot exceed 99");
  if (!variant) throw new ApiError(400, "VARIANT_UNAVAILABLE", "This item is not available for purchase");
  if (variant.stock <= 0) throw new ApiError(409, "OUT_OF_STOCK", "This item is out of stock");

  // Seller-set minimum order quantity for THIS item. Enforced here so the cart
  // can never hold a below-MOQ line (checkout re-validates it as well).
  const moq = Math.max(1, variant.moq);

  let cart = await findCartForCaller(meId);
  if (!cart) {
    cart = await ensureCartForCaller(meId);
  }

  let notice: string | null = null;

  // Merge duplicates: same variant → increment qty (capped at 99 AND at available stock).
  const existing = cart.items.find((it) => it.variantId === variant.id);
  if (existing) {
    const capped = Math.min(99, existing.qty + qty, variant.stock);
    if (capped === existing.qty) {
      notice = `Only ${variant.stock} in stock — quantity unchanged`;
    } else {
      if (capped < existing.qty + qty) notice = `Only ${variant.stock} in stock — quantity adjusted`;
      await db.cartItem.update({ where: { id: existing.id }, data: { qty: capped } });
      // Seller Insights — add_to_cart with the APPLIED delta (post − pre).
      // SLOW-003 fix: fire-and-forget — analytics must never gate the
      // response. trackAddToCart only reads cookies and enqueues into the
      // bounded in-memory queue (the DB flush rides its own 2 s timer, no
      // request-scoped DB work), and it already swallows its own failures —
      // the .catch here is belt-and-braces for a post-response context edge.
      void trackAddToCart({
        storeId: variant.product.store.id,
        productId: variant.product.id,
        variantId: variant.id,
        cartItemId: existing.id,
        preQty: existing.qty,
        postQty: capped,
        shopperId: meId,
      }).catch(() => {});
    }
  } else {
    // Respect the seller's MOQ: a smaller ask is adjusted UP to the minimum
    // (same friendly "adjusted" contract as the stock cap). If even the MOQ
    // exceeds available stock the line simply cannot exist — refuse honestly.
    if (variant.stock < moq) {
      throw new ApiError(409, "MOQ_EXCEEDS_STOCK", `Seller minimum is ${moq} but only ${variant.stock} in stock`);
    }
    const wanted = Math.max(qty, moq);
    const capped = Math.min(wanted, 99, variant.stock);
    if (capped < qty) notice = `Only ${variant.stock} in stock — quantity adjusted`;
    else if (capped > qty) notice = `Seller minimum is ${moq} — quantity adjusted`;
    const created = await db.cartItem.create({ data: { cartId: cart.id, variantId: variant.id, qty: capped } });
    // Seller Insights — add_to_cart (new line; pre = 0). Fire-and-forget
    // (SLOW-003) — never gate the response on analytics; see the twin call
    // in the merge-duplicates branch above for the rationale.
    void trackAddToCart({
      storeId: variant.product.store.id,
      productId: variant.product.id,
      variantId: variant.id,
      cartItemId: created.id,
      preQty: 0,
      postQty: capped,
      shopperId: meId,
    }).catch(() => {});
  }

  // Post-write cart re-read (deliberately KEPT, SLOW-003): shapeCart needs
  // the written line's JOINED projection — variant → product → store AND
  // product.images[0].url — which loadAddableVariant's leaner eligibility
  // include does not carry. Reconstructing the response cart from the FIRST
  // read plus the written row would silently drift imageUrl to the fallback
  // asset on every NEW line and could mis-order items under concurrent adds
  // — res.cart feeds client shared state verbatim, so contract safety wins.
  // The audit's other two cuts (the parallel leading phase above and
  // non-blocking analytics) remove the dominant serial cost; this single
  // read is the contract-safe remainder.
  const fresh = await findCartForCaller(meId);
  const payload: AddCartItemData = { cart: shapeCart(fresh), notice };
  return ok(payload, { status: 201 });
});
