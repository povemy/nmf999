import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireAnyCap } from "@/lib/auth";
import { eligibleForAdminCancel, loadFulfilmentPolicyConfig, lateCollectionDueAt } from "@/lib/fulfilment-policy";
import { isRealPspActive } from "@/lib/psp-availability";
import { getBoolSetting } from "@/lib/setting-read";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/cancellations (requireAdmin) — the ADMIN CANCELLATION QUEUE
// (returns spec §5.1-C4b, fulfilment spec §4.3, 2026-12-12 build).
// ----------------------------------------------------------------------------
// Lists:
//   1. every cancel-type request in `admin_review` (the missed-fulfilment
//      path — no seller approval, admin resolves), WITH the courier-
//      verification panel data: shipment events by source, lastSyncedAt,
//      the order's cancelEligibleAt vs collection status;
//   2. open C4a cancel requests (requested/info_requested) whose order has
//      SINCE become eligible — they GRADUATE into the queue view at READ
//      time (read-time evaluation, no cron write — the frozen invariant
//      stands; no status rewrite happens here);
//   3. the PSP interlock effective state + kill-switch for the C1 instant
//      path (the admin surface for the "auto-refund suspended — real PSP
//      active" honesty display, returns spec §5.7.6).
// ============================================================================

export const GET = handle(async () => {
  // T-08/C-08 fix: cap-gate the queue views — any admin role used to read buyer
  // emails + full after-sales conversations here while the resolve actions
  // required refunds/disputes caps (read > write privilege inversion).
  await requireAnyCap("refunds.manage", "disputes.manage");
  const now = new Date();
  const cfg = await loadFulfilmentPolicyConfig();

  // All open cancel-type requests with their orders + shipments.
  const rows = await db.returnRequest.findMany({
    where: { type: "cancel", status: { in: ["admin_review", "requested", "info_requested"] } },
    orderBy: [{ status: "asc" }, { createdAt: "asc" }],
    take: 200,
    include: {
      messages: { orderBy: { createdAt: "asc" }, take: 5 },
      order: {
        select: {
          id: true, status: true, totalMinor: true, currency: true, customerEmail: true,
          paidAt: true, fulfilledAt: true, shippedAt: true, deliveredAt: true,
          cancelEligibleAt: true, acknowledgementDueAt: true, fulfilmentDueAt: true,
          collectedAt: true, trackingNumber: true, trackingProvider: true,
          store: { select: { name: true, slug: true, seller: { select: { email: true, displayName: true } } } },
          shipment: {
            select: {
              id: true, status: true, providerId: true, awbNumber: true, courierName: true,
              bookedAt: true, pickedUpAt: true, deliveredAt: true, lastSyncedAt: true,
              events: { orderBy: { occurredAt: "desc" }, take: 12, select: { id: true, status: true, description: true, location: true, occurredAt: true, source: true } },
            },
          },
        },
      },
    },
  });

  const killSwitchOn = await getBoolSetting("orders.self_cancel_auto_refund", true);
  const realPspActive = await isRealPspActive();

  const cancellations = rows.map((r) => {
    const o = r.order;
    const adminEligible = o
      ? eligibleForAdminCancel({ status: o.status, cancelEligibleAt: o.cancelEligibleAt, collectedAt: o.collectedAt }, now)
      : false;
    return {
      id: r.id,
      orderNumber: r.orderNumber,
      orderId: r.orderId,
      status: r.status,
      // "admin_review" = the true C4b queue; "graduated" = an open C4a request
      // whose order has since crossed cancelEligibleAt (read-time upgrade).
      queueKind: r.status === "admin_review" ? "admin_review" : adminEligible ? "graduated" : "seller_review",
      adminEligible,
      buyerEmail: o?.customerEmail ?? null,
      orderStatus: o?.status ?? null,
      orderTotalMinor: o?.totalMinor ?? null,
      currency: o?.currency ?? "MYR",
      storeName: o?.store?.name ?? null,
      sellerEmail: o?.store?.seller?.email ?? null,
      createdAt: r.createdAt.toISOString(),
      // Courier-verification panel (§4.3.1): everything the admin needs to
      // adjudicate collection status from GENUINE sources only.
      verification: o
        ? {
            paidAt: o.paidAt ? o.paidAt.toISOString() : null,
            fulfilledAt: o.fulfilledAt ? o.fulfilledAt.toISOString() : null,
            shippedAt: o.shippedAt ? o.shippedAt.toISOString() : null,
            cancelEligibleAt: o.cancelEligibleAt ? o.cancelEligibleAt.toISOString() : null,
            acknowledgementDueAt: o.acknowledgementDueAt ? o.acknowledgementDueAt.toISOString() : null,
            fulfilmentDueAt: o.fulfilmentDueAt ? o.fulfilmentDueAt.toISOString() : null,
            lateCollectionDueAt: o.fulfilmentDueAt ? lateCollectionDueAt(o.fulfilmentDueAt, cfg).toISOString() : null,
            collectedAt: o.collectedAt ? o.collectedAt.toISOString() : null,
            collectionConfirmed: o.collectedAt != null,
            trackingNumber: o.trackingNumber,
            trackingProvider: o.trackingProvider,
            shipment: o.shipment
              ? {
                  status: o.shipment.status,
                  providerId: o.shipment.providerId,
                  awbNumber: o.shipment.awbNumber,
                  courierName: o.shipment.courierName,
                  bookedAt: o.shipment.bookedAt ? o.shipment.bookedAt.toISOString() : null,
                  pickedUpAt: o.shipment.pickedUpAt ? o.shipment.pickedUpAt.toISOString() : null,
                  deliveredAt: o.shipment.deliveredAt ? o.shipment.deliveredAt.toISOString() : null,
                  lastSyncedAt: o.shipment.lastSyncedAt ? o.shipment.lastSyncedAt.toISOString() : null,
                  // Events carry their SOURCE (courier_webhook | mock_sync |
                  // backfill | system) so synthetic backfills are visually
                  // distinct from genuine courier signals.
                  events: o.shipment.events.map((e) => ({
                    status: e.status,
                    description: e.description,
                    location: e.location,
                    occurredAt: e.occurredAt.toISOString(),
                    source: e.source,
                  })),
                }
              : null,
          }
        : null,
      messages: r.messages.map((m) => ({
        senderType: m.senderType,
        senderName: m.senderName,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    };
  });

  return ok({
    cancellations,
    // The C1 instant-refund effective state (the interlock display, §5.7.6).
    interlock: {
      killSwitchSetting: killSwitchOn,
      realPspActive,
      autoProcessEffective: killSwitchOn && !realPspActive,
      reason: !killSwitchOn ? "kill_switch_off" : realPspActive ? "real_psp_active" : null,
    },
  });
});
