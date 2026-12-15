// ============================================================================
// POST /api/shipping/webhook/[provider] — tracking webhook receiver (F-05).
// ----------------------------------------------------------------------------
// Payload contract (unchanged from the original receiver):
//   { event: "shipment.updated", awb, orderNumber?, status, description?, location?, occurredAt?, ts }
//
// F-05 REMEDIATION — authentication + replay protection (mirrors the payments
// webhook pattern in /api/webhooks/payments/process.ts):
//   • x-shipping-signature (header, or body.sig fallback) =
//       HMAC-SHA256(SHIPPING_WEBHOOK_SECRET, `${awb}.${status}.${ts}`) hex
//     compared timing-safe (length-guarded) — invalid ⇒ 400 BAD_SIGNATURE.
//   • ±10-minute replay window on `ts` — a correctly-signed but stale
//     delivery ⇒ 400 STALE_EVENT.
//   • Production + SHIPPING_WEBHOOK_SECRET unset ⇒ 503 SHIPPING_SECRET_UNSET
//     (FAIL CLOSED: unsigned external state transitions are never accepted;
//     no provider-native scheme is invented — this is the documented
//     platform-side shared-secret scheme the EasyParcel integration will use).
//   • Sandbox/dev falls back to a documented public demo secret so the mock
//     tracking rails keep working without env setup.
//   • 60 req/min/IP flood control before any body parsing (same as payments).
//
// Also rewritten against the CURRENT schema (the previous version predated the
// Shipment model and did not compile): shipments are looked up on
// Shipment(providerId, awbNumber); events are ShipmentEvent(shipmentId); only
// platform-booked shipments participate (legacy manual tracking has no
// platform shipment row — sellers close those via /deliver, unchanged).
// ============================================================================
import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { rateLimit } from "@/lib/rate-limit";
import { hmacSha256Hex, safeEqualHex } from "@/lib/password";
import { safeEqual } from "@/lib/secretbox";
import { deliverySideEffects } from "@/lib/shipping";
import { confirmCourierCollection, releaseOnDeliveryAnchor } from "@/lib/collection-release";
import type { ShippingWebhookBody, ShippingWebhookData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

/** Replay-acceptance window (same as the payments webhook). */
const WEBHOOK_TS_WINDOW_MS = 10 * 60_000;

/** Valid courier statuses (Shipment.status vocabulary). */
const SHIPMENT_STATUSES = ["BOOKED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"] as const;
const TERMINAL_STATUSES = ["DELIVERED", "EXCEPTION", "RETURNED"] as const;

/** F-05 fail-closed secret resolution (see file header). */
function shippingWebhookSecret(): string {
  const secret = process.env.SHIPPING_WEBHOOK_SECRET;
  if (secret && secret.length > 0) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new ApiError(
      503,
      "SHIPPING_SECRET_UNSET",
      "SHIPPING_WEBHOOK_SECRET is not configured — tracking webhook processing is disabled (fail closed)"
    );
  }
  return "sm_shipping_webhook_demo";
}

export const POST = handle(async (req: Request, ctx: { params: Promise<{ provider: string }> }) => {
  rateLimit(req, "shipping-webhook", 60); // flood control before body parsing

  const { provider } = await ctx.params;
  const providerId = provider.trim().toLowerCase();
  const body = (await req.json().catch(() => ({}))) as ShippingWebhookBody;

  const awb = String(body.awb ?? body.trackingNumber ?? "").trim();
  const status = String(body.status ?? "").trim().toUpperCase();
  const ts = Math.round(Number(body.ts ?? 0));
  if (!awb || !status) throw new ApiError(400, "VALIDATION", "awb and status are required");
  if (!SHIPMENT_STATUSES.includes(status as (typeof SHIPMENT_STATUSES)[number])) {
    throw new ApiError(400, "VALIDATION", `status must be one of: ${SHIPMENT_STATUSES.join("|")}`);
  }

  // --- signature + replay gate (BEFORE any DB access) ---
  const providedSig = req.headers.get("x-shipping-signature") ?? (body.sig ? String(body.sig) : null);
  if (!providedSig || !Number.isFinite(ts) || ts <= 0) {
    throw new ApiError(400, "BAD_SIGNATURE", "Webhook signature verification failed");
  }
  const expected = hmacSha256Hex(shippingWebhookSecret(), `${awb}.${status}.${ts}`);
  const sigMatches = safeEqualHex(providedSig, expected);
  const fresh = Math.abs(Date.now() - ts) <= WEBHOOK_TS_WINDOW_MS;
  if (!sigMatches) throw new ApiError(400, "BAD_SIGNATURE", "Webhook signature verification failed");
  if (!fresh) {
    throw new ApiError(400, "STALE_EVENT", `Webhook timestamp is outside the ±${WEBHOOK_TS_WINDOW_MS / 60_000}-minute acceptance window (replay protection)`);
  }

  // PR-EP (payment-routing hardening Phase 4c): EasyParcel provider-token
  // layer. The platform shared-secret scheme above stays the authenticated
  // inbound rail (documented in this file's header); when the operator pins
  // EASYPARCEL_WEBHOOK_TOKEN to the token EasyParcel actually sends with its
  // callbacks (header or bearer — ops maps it), that token is ALSO required,
  // timing-safe. No invented provider scheme — the token check is strictly
  // additive and configured by the merchant integration.
  if (providerId === "easyparcel") {
    const requiredToken = process.env.EASYPARCEL_WEBHOOK_TOKEN;
    if (requiredToken) {
      const provided =
        req.headers.get("x-easyparcel-token") ??
        req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ??
        null;
      if (!provided || !safeEqual(provided, requiredToken)) {
        throw new ApiError(401, "PROVIDER_TOKEN_INVALID", "EasyParcel webhook token verification failed");
      }
    }
  }

  // --- shipment lookup (platform-booked only) ---
  const shipment = await db.shipment.findFirst({
    where: { awbNumber: awb, providerId: providerId },
    include: {
      order: { select: { id: true, orderNumber: true, status: true, customerEmail: true, shopperId: true, storeId: true, store: { select: { slug: true } } } },
    },
  });
  if (!shipment) throw new ApiError(404, "NOT_FOUND", `No platform shipment with AWB '${awb}' on provider '${providerId}'`);

  // PR-EP §7.2 — STAGE B DELIVERY VERIFICATION (EasyParcel): the webhook's
  // "DELIVERED" text alone is never trusted; the authoritative provider
  // tracking endpoint is queried and the latest provider-side status must
  // independently confirm DELIVERED before delivered_at may be set. Fail
  // closed: unconfirmable or unreachable verification rejects the delivery
  // transition (the raw event remains in the platform log for reconciliation).
  if (providerId === "easyparcel" && status === "DELIVERED") {
    const { resolveShippingProviderAsync } = await import("@/lib/shipping-providers/easyparcel");
    const { provider: epProvider } = await resolveShippingProviderAsync("easyparcel");
    if (epProvider) {
      let events: Awaited<ReturnType<typeof epProvider.trackShipment>>;
      try {
        events = await epProvider.trackShipment(awb);
      } catch (e) {
        throw new ApiError(
          502,
          "TRACKING_UNAVAILABLE",
          `Authoritative tracking verification failed for AWB ${awb}: ${e instanceof Error ? e.message : String(e)} — delivery not recorded`
        );
      }
      const latest = events.length > 0 ? String(events[events.length - 1].status ?? "").toUpperCase() : "";
      if (latest !== "DELIVERED") {
        throw new ApiError(409, "TRACKING_NOT_CONFIRMED", `Provider tracking reports '${latest || "unknown"}' for AWB ${awb} — refusing to record delivery`);
      }
    }
    // Unconfigured provider (mock rails): the HMAC-verified event stands on its
    // own — the pre-existing behaviour for the sandbox courier.
  }

  const description = String(body.description ?? status).slice(0, 300);
  const location = body.location != null ? String(body.location).slice(0, 120) : null;
  const occurredAt = body.occurredAt ? new Date(String(body.occurredAt)) : new Date();
  if (Number.isNaN(occurredAt.getTime())) throw new ApiError(400, "VALIDATION", "occurredAt is not a valid date");

  // --- idempotent terminal guard + status write as ONE atomic claim ---
  // PART 2 / P2-CHG-D2 (2026-12-15): the previous read-then-skip guard raced a
  // duplicate DELIVERED delivery in the window between the status READ and
  // the UNCONDITIONAL update (double ShipmentEvent rows, double deliveredAt
  // write, and — via the stale order.status read — a duplicated delivered
  // transition + delivery side effects). The claim is now the conditional
  // updateMany itself: only a shipment NOT already terminal can be claimed; a
  // concurrent duplicate loses the claim (count 0) and returns the ignored
  // payload. Non-terminal repeat events (IN_TRANSIT twice) still land exactly
  // as before — append-only history plus the idempotent status write.
  const claim = await db.shipment.updateMany({
    where: { id: shipment.id, status: { notIn: [...TERMINAL_STATUSES] } },
    data: {
      status,
      lastSyncedAt: occurredAt,
      ...(status === "PICKED_UP" ? { pickedUpAt: occurredAt } : {}),
      ...(status === "DELIVERED" ? { deliveredAt: occurredAt } : {}),
    },
  });
  if (claim.count === 0) {
    const ignoredPayload: ShippingWebhookData = { orderNumber: shipment.order.orderNumber, shipmentStatus: shipment.status, ignored: true };
    return ok(ignoredPayload);
  }

  await db.shipmentEvent.create({
    data: { shipmentId: shipment.id, status, description, location, occurredAt, source: "courier_webhook" },
  });

  // FULFILMENT POLICY (2026-12-12): PICKED_UP from the HMAC-verified webhook
  // is a GENUINE collection — one of the ONLY two writers of Order.collectedAt
  // (confirmCourierCollection CAS-guards the write-once semantics and triggers
  // the payout-hold release for courier_collection rules). DELIVERED runs the
  // delivery fallback anchor so no hold outlives the delivery lifecycle.
  if (status === "PICKED_UP") {
    await confirmCourierCollection({ orderId: shipment.orderId, occurredAt, source: "courier_webhook" });
  }
  if (status === "DELIVERED") {
    await releaseOnDeliveryAnchor({ orderId: shipment.orderId, deliveredAt: occurredAt, receivedAt: null });
  }

  if (status === "DELIVERED" && ["shipped", "processing"].includes(shipment.order.status)) {
    // PART 2 / P2-CHG-D2: the order transition is a CAS too — two concurrent
    // DELIVERED deliveries cannot both transition the order / run delivery
    // side effects (the stale `shipment.order.status` read is only the
    // precondition hint; the conditional UPDATE is the authority).
    const moved = await db.order.updateMany({
      where: { id: shipment.order.id, status: { in: ["shipped", "processing"] } },
      data: { status: "delivered", deliveredAt: occurredAt },
    });
    if (moved.count === 1) {
      await db.orderStatusHistory.create({
        data: {
          orderId: shipment.order.id,
          fromStatus: shipment.order.status,
          toStatus: "delivered",
          actor: "system",
          note: `Courier confirmed delivery (AWB ${awb})`,
        },
      });
      await deliverySideEffects({
        order: shipment.order,
        storeSlug: shipment.order.store?.slug ?? null,
        courierName: shipment.courierName,
        awbNumber: awb,
        note: `Delivered by ${shipment.courierName ?? "courier"}`,
        deliveredAt: occurredAt,
      });
    }
  }

  await logActivity({
    actorType: "system",
    actorId: `shipping:${providerId}`,
    actorLabel: providerId,
    action: "shipment.updated",
    entityType: "order",
    entityId: shipment.order.id,
    meta: { orderNumber: shipment.order.orderNumber, awb, status },
  });

  const payload: ShippingWebhookData = { orderNumber: shipment.order.orderNumber, shipmentStatus: status };
  return ok(payload);
});
