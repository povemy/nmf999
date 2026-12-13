import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { quoteRatesFor, eddWindow, parcelWeightForItems } from "@/lib/shipping";

export const dynamic = "force-dynamic";

// POST /api/store/orders/[id]/shipping/quote
// Live courier rates for THIS order's parcel (destination + weight derived from
// the order itself so the seller can't misquote). Returns options with price
// + EDD window for the Ship modal. Rate ids are then passed to the ship
// endpoint to book (platform-billed aggregator account — Model A).
//
// PHASE-3 build gate (master preview-stability task): the original select
// referenced Product.weightGrams / Order.shipmentStatus — fields the Prisma
// schema does not have (the route predates a schema that never landed; dev
// never compiled it on-demand). Reconciled to the CURRENT schema: weight via
// the shipping module's own deterministic parcel estimator
// (parcelWeightForItems — the same estimator every other flow uses), and
// "already booked" via the Order.shipment relation presence.
export const POST = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const { store } = await requireActiveSellerStore();
  const { id } = await ctx.params;

  const order = await db.order.findFirst({
    where: { OR: [{ id }, { orderNumber: id }], storeId: store.id },
    select: {
      orderNumber: true, shippingAddressJson: true, status: true,
      shipment: { select: { id: true } },
      items: { select: { qty: true } },
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");
  if (!["paid", "processing"].includes(order.status)) {
    throw new ApiError(409, "INVALID_STATUS", `Cannot quote shipping for order in status '${order.status}'`);
  }

  let destState: string | null = null;
  let destPostcode: string | null = null;
  try {
    const addr = JSON.parse(order.shippingAddressJson || "{}") as Record<string, unknown>;
    destState = typeof addr.state === "string" ? addr.state : null;
    destPostcode = typeof addr.postcode === "string" ? addr.postcode : null;
  } catch {
    /* unparseable address — quote with null state (peninsular default) */
  }

  const weightGrams = parcelWeightForItems(order.items);
  const quotes = quoteRatesFor(weightGrams, destState);

  // PR-EP (payment-routing hardening Phase 4): Master EasyParcel live rates
  // when the provider is configured (EASYPARCEL_API_KEY or test mode) —
  // SERVER-SIDE quotation only (the seller's price is never trusted; the
  // chosen rateId is re-derived at booking time). Provider-scoped rate ids
  // ("easyparcel:{courier}:{service}") travel to the ship endpoint.
  const rates: Record<string, unknown>[] = quotes.map((q) => ({
    rateId: q.rateId,
    providerId: "mock",
    carrierCode: q.carrierCode,
    carrierName: q.carrierName,
    service: q.service,
    serviceName: q.serviceName,
    priceMinor: q.priceMinor,
    etaDaysMin: q.etaDaysMin,
    etaDaysMax: q.etaDaysMax,
    eddFrom: eddWindow(q.etaDaysMin, q.etaDaysMax).fromISO,
    eddTo: eddWindow(q.etaDaysMin, q.etaDaysMax).toISO,
    zone: q.zone,
  }));
  const { resolveShippingProviderAsync } = await import("@/lib/shipping-providers/easyparcel");
  const { platformPickupPostcode } = await import("@/lib/shipping-cost");
  const ep = await resolveShippingProviderAsync("easyparcel");
  if (ep.provider) {
    const pickupPostcode = store.pickupPostcode ?? (await platformPickupPostcode());
    try {
      const epQuotes = await ep.provider.quoteRates({
        pickupPostcode,
        deliveryPostcode: destPostcode ?? "",
        deliveryState: destState,
        weightGrams,
        itemCount: order.items.length,
      });
      for (const q of epQuotes) {
        rates.push({
          rateId: q.rateId,
          providerId: "easyparcel",
          carrierCode: q.courierCode,
          carrierName: q.courierName,
          service: q.serviceLevel,
          serviceName: `${q.courierName} · ${q.serviceLevel}`,
          priceMinor: q.priceMinor,
          etaDaysMin: q.etaDaysMin,
          etaDaysMax: q.etaDaysMax,
          eddFrom: q.etaDaysMin != null && q.etaDaysMax != null ? eddWindow(q.etaDaysMin, q.etaDaysMax).fromISO : null,
          eddTo: q.etaDaysMin != null && q.etaDaysMax != null ? eddWindow(q.etaDaysMin, q.etaDaysMax).toISO : null,
          zone: destState && !/^(selangor|kuala lumpur|putrajaya|negeri sembilan|melaka|johor|perak|penang|kedah|perlis|pahang)$/i.test(destState) ? "east" : "west",
        });
      }
    } catch {
      /* provider quote failure: the mock rates still serve the modal — the
       * easyparcel option simply does not appear this round (honest absence) */
    }
  }

  return ok({
    orderNumber: order.orderNumber,
    weightGrams,
    destState,
    destPostcode,
    alreadyBooked: !!order.shipment,
    rates,
  });
});
