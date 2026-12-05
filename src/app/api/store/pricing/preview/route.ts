import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { readBody, reqNum } from "@/app/api/admin/_helpers";
import { buildPricingPreview } from "@/lib/platform-fee";

// ============================================================================
// POST /api/store/pricing/preview (requireActiveSellerStore)
// LIVE seller pricing calculator — backend is the source of truth (the seller
// product-form preview panel calls this debounced on every price edit).
// Response = the exact fields the seller UI panel displays: progressive stage
// breakdown, minimum-fee adjustment, effective NOMOFEE percentage (separate
// from PSP), campaign savings, and estimated proceeds before/after PSP.
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  const { me } = await requireActiveSellerStore();
  const body = await readBody(req);

  const priceMinor = Math.round(reqNum(body, "priceMinor"));
  const qty = Math.max(1, Math.round(Number(body.qty ?? 1)) || 1);
  if (priceMinor < 0 || priceMinor > 100_000_000) throw new ApiError(400, "VALIDATION", "priceMinor out of range");

  const preview = await buildPricingPreview({ priceMinor, qty, sellerId: me.id });
  return ok({
    ...preview,
    // Panel copy guidance (kept server-side so all sellers see identical wording)
    disclaimer:
      "NOMOFEE applies progressive platform pricing with a minimum RM1 fee per successful seller order. Your actual platform fee is calculated from your final seller-order subtotal. Payment processing charges are separate.",
    bundlingHint:
      qty <= 1
        ? "Bundling multiple products in one order from your store can help spread the minimum RM1 platform fee across a higher order value."
        : null,
  });
});
