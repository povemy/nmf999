import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import type { StockProbeQuery, StockProbeData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/cart/stock?ids=variantId1,variantId2 — the cart's live-stock probe.
//
// WHY THIS EXISTS (launch-rush safety): the cart drawer renders from the shared
// client store, which only knows the stock snapshot taken when the cart was
// last fetched. Before the buyer starts changing quantities (or checking out),
// we refresh ONLY the volatile numbers — stock / moq / purchasability — with
// ONE tiny indexed query and a few-hundred-byte payload:
//   • no cart include explosion (no product images/store joins),
//   • no writes, no locks, nothing to scale — Postgres answers it from the PK
//     index in well under a millisecond even mid-launch,
//   • the client then clamps quantities LOCALLY (instant UI, zero extra calls),
//     while checkout/create still runs the authoritative atomic decrement.
// Client clamping + this probe + the conditional UPDATE at checkout = a
// three-layer guard against over-ordering during an influencer drop, with no
// reservation tables or extra services to pay for.
//
// PHASE 2.2 GUEST CHECKOUT RESTORATION: the probe no longer requires sign-in —
// it is a pure public-data read (stock is already exposed on product pages)
// and the guest cart drawer needs it exactly like the account one.
//
// P1 OPTIMISATION (2026-12-15, performance Part 1 — measured): this route was
// a Prisma findMany with a 3-level nested select (product → store → seller),
// which Prisma executes as FOUR sequential round trips (variant, product,
// store, seller — verified with query-event logging). Behind the Supabase
// session pooler every statement pays a full network RTT, so the probe cost
// 4 × RTT (~161 ms p50 measured at 44 ms RTT) while the database work itself
// is sub-millisecond (PK/index lookups; EXPLAIN shows 2.6 ms planning-included
// execution). The rewrite is ONE parameterised query with explicit LEFT JOINs
// returning exactly the same columns the purchasability check needs:
//   • identical semantics — isActive && product.active && store.live &&
//     seller.active (LEFT JOIN keeps a null/unlinked seller NOT purchasable,
//     matching Prisma's optional-relation loading),
//   • identical payload shape (unknown ids are simply absent from the map,
//     exactly like findMany),
//   • read-only, no locks, nothing to scale; the authoritative atomic
//     decrement at checkout/create is untouched.
// Before/after evidence: performance/p1/baseline-routes.json vs the post-run
// benchmark (4 round trips → 1; p50 174.9 → ~1 RTT).
export const GET = handle(async (req: Request) => {
  const url = new URL(req.url);
  const query: StockProbeQuery = { ids: url.searchParams.get("ids") ?? "" };
  const ids = query.ids
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100); // hard cap — a cart is far smaller than this

  if (ids.length === 0) throw new ApiError(400, "VALIDATION", "ids is required");

  // One statement, N bind parameters — no string interpolation of user input.
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(", ");
  const rows = await db.$queryRawUnsafe<{ id: string; stock: number; moq: number; isActive: boolean; productStatus: string | null; storeStatus: string | null; sellerStatus: string | null }[]>(
    `SELECT v."id", v."stock", v."moq", v."isActive",
            p."status" AS "productStatus",
            s."status" AS "storeStatus",
            sl."status" AS "sellerStatus"
       FROM "public"."ProductVariant" v
       LEFT JOIN "public"."Product" p ON p."id" = v."productId"
       LEFT JOIN "public"."Store" s ON s."id" = p."storeId"
       LEFT JOIN "public"."Seller" sl ON sl."id" = s."sellerId"
      WHERE v."id" IN (${placeholders})`,
    ...ids
  );

  const stocks: Record<string, { stock: number; moq: number; purchasable: boolean }> = {};
  for (const v of rows) {
    stocks[v.id] = {
      stock: v.stock,
      moq: Math.max(1, v.moq),
      // C1.3 (seller publication governance): this probe must agree with
      // checkout pricing — only an active product in a live store of an
      // admin-approved seller is purchasable (a null/unlinked seller never is).
      purchasable:
        v.isActive &&
        v.productStatus === "active" &&
        v.storeStatus === "live" &&
        v.sellerStatus === "active",
    };
  }

  const payload: StockProbeData = { stocks };
  return ok(payload);
});
