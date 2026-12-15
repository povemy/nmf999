import { db } from "@/lib/db";
import { handle, ok, ApiError, transitionOrder, dispatchStoreWebhooks, notify, logActivity } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { assertNoCancellationFreeze, casTransition, stampFulfilmentDueAt } from "@/lib/fulfilment-guards";
import {
  assertShippable,
  bookShipment,
  findQuote,
  parcelWeightForItems,
  pushBuyerNotificationForShipped,
} from "@/lib/shipping";
import { parseJson } from "@/lib/json";
import { randomToken } from "@/lib/password";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { reconcileShippingCost, platformPickupPostcode } from "@/lib/shipping-cost";
import { resolveShippingProviderAsync, easyparcelBookingGate } from "@/lib/shipping-providers/easyparcel";
import { refreshWalletCache } from "@/lib/ledger";
import type { ShippingBookingResult } from "@/lib/shipping-providers/types";
import type { ShipBody, ShipData } from "@/lib/types/api-contract";
import type { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// POST /api/store/orders/[id]/ship
//   {mode:"platform", rateId}            → book via the platform mock courier
//   {mode:"manual", provider, trackingNumber}
//   {provider, trackingNumber}           → legacy manual body (still works)
//
// PART 2 / P2-CHG-C3 (2026-12-15): EasyParcel platform bookings run under
// bounded admission (lib/admission.ts — 2 in-flight / queue 16 / wait 10 s,
// env-overridable). The gate is acquired BEFORE the impl runs — so a shed
// (clean retryable 503 BOOKING_BUSY + Retry-After) happens BEFORE the rate
// quote fetch, the TX1 PENDING_BOOKING claim and any provider call: nothing is
// claimed and the seller's retry is clean. Non-EasyParcel paths (mock courier,
// manual) skip the gate entirely. The body is PEEKED via req.clone() — the
// original stream stays unconsumed for the real handler.
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  let isEpBooking = false;
  try {
    const peek = (await req.clone().json().catch(() => ({}))) as { mode?: string; providerId?: string; rateId?: string };
    const peekMode = peek.mode == null ? null : String(peek.mode).trim();
    const peekRateId = String(peek.rateId ?? "").trim();
    const peekProviderId = peek.providerId == null ? (peekRateId.startsWith("easyparcel:") ? "easyparcel" : "mock") : String(peek.providerId).trim();
    isEpBooking = peekMode === "platform" && peekProviderId === "easyparcel";
  } catch {
    /* peek failures never block shipping — the impl will surface real body errors */
  }
  if (!isEpBooking) return shipRouteImpl(req, ctx);
  const admission = await easyparcelBookingGate().acquire(
    (msWaited) =>
      new ApiError(
        503,
        "BOOKING_BUSY",
        "EasyParcel booking is at capacity right now — nothing was submitted to the provider, please retry shortly",
        { retriable: true, waitedMs: msWaited },
        { "Retry-After": "3" }
      )
  );
  try {
    return await shipRouteImpl(req, ctx);
  } finally {
    admission.release();
  }
});

async function shipRouteImpl(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  const { me, store } = await requireActiveSellerStore();
  const { id } = await ctx.params;
  const body = (await req.json().catch(() => ({}))) as ShipBody;
  const mode = body.mode == null ? null : String(body.mode).trim();

  const order = await db.order.findFirst({
    where: { OR: [{ id }, { orderNumber: id }], storeId: store.id },
    include: {
      items: { select: { qty: true } },
      store: { select: { id: true, name: true, slug: true, seller: { select: { wallet: { select: { id: true } } } } } },
      shipment: true,
    },
  });
  if (!order) throw new ApiError(404, "NOT_FOUND", "Order not found");
  // Edge H freeze — an admin-review cancellation request freezes the order.
  await assertNoCancellationFreeze(order.id);
  assertShippable(order);

  const destState = parseJson<{ state?: string }>(order.shippingAddressJson, {}).state ?? "";

  if (mode === "platform") {
    const rateId = String(body.rateId ?? "").trim();
    const providerId = body.providerId == null ? (rateId.startsWith("easyparcel:") ? "easyparcel" : "mock") : String(body.providerId).trim();
    if (!rateId) throw new ApiError(400, "VALIDATION", "rateId is required for platform shipping");
    if (providerId !== "mock" && providerId !== "easyparcel") {
      throw new ApiError(400, "VALIDATION", "Unknown shipping provider — 'mock' and 'easyparcel' are available");
    }

    // ======================================================================
    // PR-EP (payment-routing hardening Phase 4) — MASTER EASYPARCEL BOOKING
    // ======================================================================
    // Two-phase external operation (spec §6.3): TX1 claims the booking op on
    // the Shipment row (PENDING_BOOKING + unique bookingOpId) with order-state
    // re-verification; the provider network call runs OUTSIDE any transaction;
    // TX2 finalises (BOOKED + AWB + actual-cost reconciliation postings + CAS
    // order transition). Timeout discipline: a failed network call FIRST asks
    // the provider whether the original op succeeded (recoverBooking) — a
    // timeout is NEVER treated as provider failure and never re-booked blind.
    // The unique (providerId, awbNumber) constraint backstops duplicate AWBs.
    if (providerId === "easyparcel") {
      const { provider, reason } = await resolveShippingProviderAsync("easyparcel");
      if (!provider) {
        throw new ApiError(
          reason === "not_configured" ? 503 : 400,
          "SHIPPING_NOT_CONFIGURED",
          "EasyParcel master-account booking is not configured (EASYPARCEL_API_KEY / test mode)"
        );
      }
      const walletId = order.store.seller?.wallet?.id;
      if (!walletId) throw new ApiError(500, "WALLET_MISSING", "Seller wallet missing for shipping-cost accounting");

      // Server-side quote re-derivation — the seller's price is NEVER trusted.
      const addr = parseJson<{ postcode?: string; state?: string }>(order.shippingAddressJson, {});
      const destPostcode = typeof addr.postcode === "string" ? addr.postcode : "";
      const destState = typeof addr.state === "string" ? addr.state : "";
      const weightGrams = parcelWeightForItems(order.items);
      const pickupPostcode = store.pickupPostcode ?? (await platformPickupPostcode());
      const quotes = await provider.quoteRates({
        pickupPostcode,
        deliveryPostcode: destPostcode,
        deliveryState: destState,
        weightGrams,
        itemCount: order.items.length,
      });
      const quote = quotes.find((q) => q.rateId === rateId);
      if (!quote) {
        throw new ApiError(404, "RATE_NOT_FOUND", "That courier rate is no longer available — fetch a fresh quote");
      }
      if (order.shipment && order.shipment.status !== "PENDING_BOOKING") {
        throw new ApiError(409, "ALREADY_BOOKED", `A shipment (${order.shipment.awbNumber ?? "pending"}) already exists for this order`);
      }

      // --- STUCK-CLAIM RECOVERY (3-stage audit fix, 2026-12-14) -------------
      // A PENDING_BOOKING row means a previous attempt may have committed at
      // the PROVIDER while TX2 never landed (crash between phases, or booking
      // timeout). A retry must NEVER mint a second provider order (the old
      // flow overwrote the row with a fresh bookingOpId and booked AGAIN —
      // duplicate master-account charge). Discipline: query BEFORE retry —
      // recoverBooking(existing op) either confirms (finalize THAT booking) or
      // stays honestly unknown (retry blocked until ops reconciles).
      let recoveredBooking: ShippingBookingResult | null = null;
      if (order.shipment && order.shipment.bookingOpId) {
        recoveredBooking = await provider.recoverBooking(order.shipment.bookingOpId).catch(() => null);
        if (!recoveredBooking) {
          throw new ApiError(
            409,
            "BOOKING_PENDING_RECONCILIATION",
            "A booking attempt is pending for this order (in flight or awaiting reconciliation) — a retry cannot mint a second courier booking. Refresh your order list; if it remains stuck, contact support for ops reconciliation."
          );
        }
      }

      // --- TX 1: claim the booking operation (idempotent claim id) --------
      const bookingOpId = `bkg_${randomToken(12)}`;
      let shipmentRow;
      let booking: ShippingBookingResult;
      if (!recoveredBooking) {
      try {
        shipmentRow = await db.$transaction(async (tx) => {
          const fresh = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } });
          if (!fresh || !["paid", "processing"].includes(fresh.status)) {
            throw new ApiError(409, "INVALID_STATUS", `Order moved to '${fresh?.status ?? "unknown"}' before the booking landed`);
          }
          const data = {
            providerId: "easyparcel",
            status: "PENDING_BOOKING",
            bookingOpId,
            courierCode: quote.courierCode,
            serviceLevel: quote.serviceLevel,
            quoteRef: quote.rateId,
            weightGrams,
            quotedShippingMinor: order.shippingMinor,
            costBearer: "seller",
          };
          return order.shipment
            ? tx.shipment.update({ where: { id: order.shipment.id }, data })
            : tx.shipment.create({ data: { orderId: order.id, storeId: store.id, ...data } });
        });
      } catch (err) {
        // Concurrent booking race: the rival created the shipment row first
        // (unique orderId) — surface as the SAME 409 the ALREADY_BOOKED guard
        // produces, never a raw 500.
        if (err instanceof Error && /Unique constraint/i.test(err.message ?? "")) {
          throw new ApiError(409, "ALREADY_BOOKED", "A booking is already in flight for this order — refresh your order list");
        }
        throw err;
      }

      // --- External operation: booking + payment on the master account ----
      try {
        booking = await provider.bookShipment({
          bookingOpId,
          orderRef: order.orderNumber,
          quote,
          pickupPostcode,
          deliveryPostcode: destPostcode,
          weightGrams,
          recipient: {
            name: order.customerName,
            phone: order.customerPhone,
            address: (parseJson<Record<string, unknown>>(order.shippingAddressJson, {}).address as string | undefined) ?? undefined,
            postcode: destPostcode || undefined,
            state: destState || undefined,
          },
          sender: { name: store.name, phone: store.supportPhone, postcode: pickupPostcode },
        });
      } catch (err) {
        // TIMEOUT DISCIPLINE: query before any retry decision (spec §6.3).
        const recovered = await provider.recoverBooking(bookingOpId).catch(() => null);
        if (recovered) {
          booking = recovered;
        } else {
          // Honest ambiguous state: the op stays PENDING_BOOKING with evidence —
          // a retry can NEVER mint a second AWB blindly.
          await db.shipmentEvent.create({
            data: {
              shipmentId: shipmentRow.id,
              status: "BOOKING_TIMEOUT",
              description: `Booking attempt ${bookingOpId} failed: ${err instanceof Error ? err.message : String(err)} — pending ops reconciliation before any retry`,
              source: "system",
            },
          });
          throw new ApiError(
            502,
            "SHIPPING_BOOKING_TIMEOUT",
            "The EasyParcel booking could not be confirmed — the attempt is recorded and a retry is blocked until ops reconciles whether the original booking succeeded"
          );
        }
      }
      } else {
        // Recovered path: finalize THE original booking — no fresh claim, no
        // second provider order. Auditable evidence on the shipment timeline.
        shipmentRow = order.shipment!;
        booking = recoveredBooking;
        await db.shipmentEvent.create({
          data: {
            shipmentId: shipmentRow.id,
            status: "BOOKING_RECOVERED",
            description: `Recovered in-flight booking ${shipmentRow.bookingOpId} (${booking.providerRef} / AWB ${booking.awbNumber}) — finalized by seller retry instead of re-booking`,
            source: "system",
          },
        });
      }

      // --- TX 2: finalise — AWB + actual-cost reconciliation + transition --
      try {
        const finalShipment = await db.$transaction(async (tx) => {
          const updated = await tx.shipment.update({
            where: { id: shipmentRow.id },
            data: {
              status: "BOOKED",
              providerRef: booking.providerRef,
              awbNumber: booking.awbNumber,
              courierName: booking.courierName,
              trackingUrl: booking.trackingUrl ?? null,
              labelUrl: booking.labelUrl ?? null,
              actualShippingMinor: booking.actualCostMinor,
              bookedAt: new Date(),
            },
          });
          await tx.shipmentEvent.create({
            data: { shipmentId: updated.id, status: "BOOKED", description: `EasyParcel booking ${booking.providerRef} confirmed`, source: "courier_webhook" },
          });
          // Actual-cost reconciliation (T-EP1..4): quoted = the CHECKOUT-LOCKED
          // order shipping snapshot (the buyer-paid reserve — RM8 in the spec
          // fixture); actual = the authoritative provider charge. THREE-WAY
          // ALLOCATION: orderId routes the quoted leg through the order's
          // SHIPPING_RESERVE when one exists (new-model orders); legacy orders
          // (no reserve row) keep the seller-payable sourcing.
          if (order.shippingMinor > 0 || booking.actualCostMinor > 0) {
            await reconcileShippingCost({
              shipmentId: updated.id,
              orderNumber: order.orderNumber,
              walletId,
              orderId: order.id,
              quotedMinor: order.shippingMinor,
              actualMinor: booking.actualCostMinor,
              tx,
            });
          }
          await tx.shipment.update({ where: { id: updated.id }, data: { reconciledAt: new Date() } });
          return updated;
        });

        // CAS paid|processing → shipped (race-safe against buyer C1 self-cancel
        // and concurrent fulfilment requests) + commitment clock stamping.
        const now = new Date();
        const newStatus = await casTransition({
          orderId: order.id,
          fromStatuses: ["paid", "processing"],
          toStatus: "shipped",
          actor: "seller",
          note: `Booked ${booking.courierName} (EasyParcel master account) · AWB ${booking.awbNumber}`,
          timestamps: { shippedAt: now },
        });
        if (newStatus == null) {
          throw new ApiError(409, "INVALID_STATUS", "The order moved before the booking landed — refresh your order list (the booked AWB is preserved on the shipment)");
        }
        await stampFulfilmentDueAt(order.id);
        const fresh = await db.order.update({
          where: { id: order.id },
          data: { trackingProvider: "easyparcel", trackingNumber: booking.awbNumber },
        });

        await dispatchStoreWebhooks({
          storeId: store.id,
          event: "order.shipped",
          payload: { orderNumber: order.orderNumber, tracking: booking.awbNumber, provider: "easyparcel", courier: booking.courierName },
        });
        await notify({
          event: "order.shipped",
          channel: "email",
          recipient: order.customerEmail,
          subject: `Your order ${order.orderNumber} has shipped`,
        });
        await pushBuyerNotificationForShipped({
          shopperId: order.shopperId,
          orderNumber: order.orderNumber,
          storeId: store.id,
          storeName: store.name,
          storeSlug: store.slug,
          courierName: booking.courierName,
          awbNumber: booking.awbNumber,
        });
        await logActivity({
          actorType: "seller",
          actorId: me.id,
          actorLabel: me.email,
          action: "order.shipped",
          entityType: "order",
          entityId: order.id,
          meta: {
            orderNumber: order.orderNumber,
            mode: "platform",
            provider: "easyparcel",
            rateId,
            awb: booking.awbNumber,
            courier: booking.courierName,
            bookingOpId: shipmentRow.bookingOpId ?? bookingOpId,
            quotedShippingMinor: order.shippingMinor,
            actualShippingMinor: booking.actualCostMinor,
          },
        });
        finintPostCommitHook({ kind: "shipment_booked" });

        // Wallet-cache refresh (display-only projection — same post-commit
        // pattern as every other money path; T-EP1..3 touch the seller payable,
        // so the cache MUST catch up or the finint drift check fires).
        try {
          await refreshWalletCache(walletId);
        } catch {
          /* benign, self-heals on the next wallet event/read */
        }

        const payload: ShipData = {
          id: fresh.id,
          status: fresh.status,
          shippedAt: fresh.shippedAt ? fresh.shippedAt.toISOString() : null,
          trackingNumber: booking.awbNumber,
          trackingProvider: "easyparcel",
          shipmentStatus: finalShipment.status,
          shipment: {
            awbNumber: booking.awbNumber,
            courierName: booking.courierName,
            etaFrom: finalShipment.etaFrom ? finalShipment.etaFrom.toISOString() : null,
            etaTo: finalShipment.etaTo ? finalShipment.etaTo.toISOString() : null,
            labelUrl: finalShipment.labelUrl,
          },
        } as unknown as ShipData;
        return ok(payload);
      } catch (err) {
        // Duplicate-AWB backstop (unique (providerId, awbNumber)) — a concurrent
        // booking race surfaces as P2002 here.
        if (err instanceof Error && err.message?.includes("Unique constraint")) {
          throw new ApiError(409, "DUPLICATE_AWB", "That AWB already exists for this provider — duplicate booking rejected");
        }
        throw err;
      }
    }

    // (legacy) mock courier path — unchanged semantics ------------------------
    if (providerId === "mock" && !rateId.startsWith("mock:")) {
      // an easyparcel rateId cannot ride the mock engine
      throw new ApiError(400, "VALIDATION", "rateId does not belong to the selected provider");
    }
    const quote = findQuote(
      rateId,
      { weightGrams: parcelWeightForItems(order.items), itemCount: order.items.length },
      { state: destState }
    );
    if (!quote) {
      throw new ApiError(404, "RATE_NOT_FOUND", "That courier rate is no longer available — fetch a fresh quote");
    }

    const shipment = await bookShipment(
      {
        id: order.id,
        orderNumber: order.orderNumber,
        storeId: store.id,
        storeName: store.name,
        customerName: order.customerName,
        shippingAddressJson: order.shippingAddressJson,
        items: order.items,
      },
      quote
    );

    // CAS-guarded paid|processing → shipped (race-safe against the buyer's
    // C1 self-cancel claim); stamps the commitment clock (skip-Processing
    // orders get their WD+N clock from shippedAt — min() anchor).
    const now = new Date();
    const newStatus = await casTransition({
      orderId: order.id,
      fromStatuses: ["paid", "processing"],
      toStatus: "shipped",
      actor: "seller",
      note: `Booked ${quote.courierName} (platform) · AWB ${shipment.awbNumber}`,
      timestamps: { shippedAt: now },
    });
    if (newStatus == null) {
      throw new ApiError(409, "INVALID_STATUS", "The order moved before the booking landed — refresh your order list");
    }
    await stampFulfilmentDueAt(order.id);
    const fresh = await db.order.update({
      where: { id: order.id },
      data: { trackingProvider: "mock", trackingNumber: shipment.awbNumber },
    });

    await dispatchStoreWebhooks({
      storeId: store.id,
      event: "order.shipped",
      payload: { orderNumber: order.orderNumber, tracking: shipment.awbNumber, provider: "mock", courier: quote.courierName },
    });
    await notify({
      event: "order.shipped",
      channel: "email",
      recipient: order.customerEmail,
      subject: `Your order ${order.orderNumber} has shipped`,
    });
    await pushBuyerNotificationForShipped({
      shopperId: order.shopperId,
      orderNumber: order.orderNumber,
      storeId: store.id,
      storeName: store.name,
      storeSlug: store.slug,
      courierName: quote.courierName,
      awbNumber: shipment.awbNumber,
    });
    await logActivity({
      actorType: "seller",
      actorId: me.id,
      actorLabel: me.email,
      action: "order.shipped",
      entityType: "order",
      entityId: order.id,
      meta: { orderNumber: order.orderNumber, mode: "platform", rateId, awb: shipment.awbNumber, courier: quote.courierName },
    });

    // shippedAt (Date|null, stamped by transitionOrder above) and awbNumber
    // (nullable on the snapshot, generated non-null) vs contract strings.
    const payload: ShipData = {
      id: fresh.id,
      status: fresh.status,
      shippedAt: fresh.shippedAt ? fresh.shippedAt.toISOString() : null,
      trackingNumber: shipment.awbNumber,
      trackingProvider: "mock",
      shipmentStatus: shipment.status,
      shipment: {
        awbNumber: shipment.awbNumber,
        courierName: shipment.courierName,
        etaFrom: shipment.etaFrom ? shipment.etaFrom.toISOString() : null,
        etaTo: shipment.etaTo ? shipment.etaTo.toISOString() : null,
        labelUrl: shipment.labelUrl,
      },
    } as unknown as ShipData;
    return ok(payload);
  }

  // Legacy manual mode — {provider, trackingNumber} (explicit or implicit).
  const provider = String(body.provider ?? "").trim();
  const trackingNumber = String(body.trackingNumber ?? "").trim();
  if (!provider || !trackingNumber) {
    throw new ApiError(400, "VALIDATION", "provider and trackingNumber are required (or use mode:'platform' with rateId)");
  }
  if (mode && mode !== "manual") {
    throw new ApiError(400, "VALIDATION", "mode must be 'platform' or 'manual'");
  }

  // CAS-guarded paid|processing → shipped + commitment clock stamping
  // (manual-mode orders can never fabricate collection — their holds use the
  // fallback release anchors; owner decision Q5b).
  const manualNow = new Date();
  const manualStatus = await casTransition({
    orderId: order.id,
    fromStatuses: ["paid", "processing"],
    toStatus: "shipped",
    actor: "seller",
    note: `Shipped via ${provider}: ${trackingNumber}`,
    timestamps: { shippedAt: manualNow },
  });
  if (manualStatus == null) {
    throw new ApiError(409, "INVALID_STATUS", "The order moved before it could be marked shipped — refresh your order list");
  }
  await stampFulfilmentDueAt(order.id);

  const fresh = await db.order.update({
    where: { id: order.id },
    data: { trackingProvider: provider, trackingNumber },
  });

  await dispatchStoreWebhooks({
    storeId: store.id,
    event: "order.shipped",
    payload: { orderNumber: order.orderNumber, tracking: trackingNumber, provider },
  });

  await notify({
    event: "order.shipped",
    channel: "email",
    recipient: order.customerEmail,
    subject: `Your order ${order.orderNumber} has shipped`,
  });

  await pushBuyerNotificationForShipped({
    shopperId: order.shopperId,
    orderNumber: order.orderNumber,
    storeId: store.id,
    storeName: store.name,
    storeSlug: store.slug,
    courierName: provider,
    awbNumber: trackingNumber,
  });

  await logActivity({
    actorType: "seller",
    actorId: me.id,
    actorLabel: me.email,
    action: "order.shipped",
    entityType: "order",
    entityId: order.id,
    meta: { orderNumber: order.orderNumber, provider, trackingNumber },
  });

  // shippedAt (Date|null, stamped by transitionOrder above) vs contract string.
  const payload: ShipData = {
    id: fresh.id,
    status: fresh.status,
    shippedAt: fresh.shippedAt ? fresh.shippedAt.toISOString() : null,
    trackingNumber,
    trackingProvider: provider,
    shipmentStatus: null,
    shipment: null,
  } as unknown as ShipData;
  return ok(payload);
}
