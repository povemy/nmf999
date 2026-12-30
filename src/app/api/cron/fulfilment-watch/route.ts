import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { toJson } from "@/lib/json";
import { recordSellerPerformanceEvent } from "@/lib/seller-performance-event";
import { loadFulfilmentPolicyConfig, lateCollectionDueAt } from "@/lib/fulfilment-policy";

export const dynamic = "force-dynamic";

// ============================================================================
// FULFILMENT-WATCH TICK (cron) — the seller-consequence + watchdog rail
// (fulfilment policy §5.2, 2026-12-12 build).
// ----------------------------------------------------------------------------
// Per tick (internally throttled to ~5 minutes):
//   (1) record `order_not_acknowledged` — paid orders past
//       acknowledgementDueAt with no fulfilment artefacts (soft violation);
//   (2) record `late_collection` — committed orders uncollected past the
//       ladder clock (fulfilmentDueAt + grace, owner decision Q2), or
//       collected later than it (delayMinutes updated on the existing row);
//   (3) record `missed_fulfilment_protection` — an admin-path (C4b) request
//       exists: the buyer protection actually engaged;
//   (4) non-delivery WATCHDOG (Q1 package) — collected-but-undelivered
//       parcels with no tracking progress for N days, or courier RETURNED —
//       raise an ADMIN ALERT only (never writes requests, never cancels,
//       never moves money; the frozen invariants stand);
//   (5) courier-outage auto-waive — collection violations inside an
//       operator-marked outage window + 24h are waived automatically (the
//       prompt's "genuine courier problems" clause; the outage window is
//       SET BY AN OPERATOR via the `cron.fulfilment_watch.outage` Setting —
//       this sandbox's mock courier cannot "go down", so the sweep never
//       pretends to detect what it cannot).
// NOTHING ELSE: never transitions orders, never touches ReturnRequest or
// Refund rows (the admin queue evaluates cancel-request eligibility at READ
// time), never moves money.
//
// Durable-tick pattern shared with the other rails: outcome recorded in
// Setting `cron.fulfilment_watch.last`; cron-auth guarded; every recorder is
// idempotent (unique (orderId, type) + conditional updates).
// ============================================================================

const LAST_RUN_KEY = "cron.fulfilment_watch.last";
const OUTAGE_KEY = "cron.fulfilment_watch.outage";
const THROTTLE_MS = 5 * 60_000;
const BATCH = 100;

type Outcome = {
  throttled?: boolean;
  ranAt: string;
  notAcknowledged: number;
  lateCollectionNew: number;
  lateCollectionUpdated: number;
  missedProtection: number;
  watchdogAlerts: number;
  outageWaived: number;
};

export const POST = handle(async (req: Request) => {
  const auth = assertCronAuth(req);
  const now = new Date();

  // In-process throttle (globalThis — Turbopack duplicates module instances).
  const g = globalThis as Record<string, unknown>;
  const last = typeof g.__fulfilmentWatchAt === "number" ? g.__fulfilmentWatchAt : 0;
  if (now.getTime() - last < THROTTLE_MS) {
    const outcome: Outcome = { throttled: true, ranAt: now.toISOString(), notAcknowledged: 0, lateCollectionNew: 0, lateCollectionUpdated: 0, missedProtection: 0, watchdogAlerts: 0, outageWaived: 0 };
    return ok(outcome);
  }
  g.__fulfilmentWatchAt = now.getTime();

  const cfg = await loadFulfilmentPolicyConfig();
  const stats: Outcome = {
    ranAt: now.toISOString(),
    notAcknowledged: 0,
    lateCollectionNew: 0,
    lateCollectionUpdated: 0,
    missedProtection: 0,
    watchdogAlerts: 0,
    outageWaived: 0,
  };

  // ------------------------------------------------------------------ (1)
  // order_not_acknowledged — paid, no fulfilledAt, no booking, past the
  // acknowledgement clock. Unique (orderId, type) makes re-recording a no-op.
  const stalled = await db.order.findMany({
    where: {
      status: "paid",
      fulfilledAt: null,
      trackingNumber: null,
      acknowledgementDueAt: { lt: now },
      shipment: null,
    },
    select: { id: true, orderNumber: true, storeId: true, store: { select: { sellerId: true } } },
    take: BATCH,
  });
  for (const o of stalled) {
    const sellerId = o.store?.sellerId;
    if (!sellerId) continue;
    try {
      const inserted = await recordSellerPerformanceEvent({
        sellerId,
        storeId: o.storeId,
        type: "order_not_acknowledged",
        orderId: o.id,
        orderNumber: o.orderNumber,
        evidenceJson: toJson({ detectedAt: now.toISOString(), clock: "acknowledgementDueAt" }),
      });
      if (inserted) stats.notAcknowledged++;
    } catch {
      /* unexpected failure — same swallow contract as the previous
       * create()+catch form (duplicates themselves can no longer throw:
       * ON CONFLICT DO NOTHING handles them without a DB error). */
    }
  }

  // ------------------------------------------------------------------ (2)
  // late_collection — the Q2 ladder clock: fulfilmentDueAt + grace (the SAME
  // moment the buyer's admin-path cancel button appears — consequences and
  // protection move in lockstep).
  const committed = await db.order.findMany({
    where: {
      status: { in: ["paid", "processing", "shipped"] },
      fulfilmentDueAt: { not: null },
    },
    select: {
      id: true, orderNumber: true, storeId: true, fulfilmentDueAt: true, collectedAt: true,
      store: { select: { sellerId: true } },
    },
    take: BATCH,
  });
  for (const o of committed) {
    if (!o.fulfilmentDueAt || !o.store?.sellerId) continue;
    const ladderAt = lateCollectionDueAt(o.fulfilmentDueAt, cfg);
    const sellerId = o.store.sellerId;
    if (o.collectedAt == null) {
      // Still uncollected past the ladder clock → violation (delayMinutes
      // stays NULL while uncollected).
      if (now > ladderAt) {
        try {
          const inserted = await recordSellerPerformanceEvent({
            sellerId,
            storeId: o.storeId,
            type: "late_collection",
            orderId: o.id,
            orderNumber: o.orderNumber,
            evidenceJson: toJson({ ladderAt: ladderAt.toISOString(), fulfilmentDueAt: o.fulfilmentDueAt.toISOString(), uncollectedAt: now.toISOString() }),
          });
          if (inserted) stats.lateCollectionNew++;
        } catch {
          /* unexpected failure — dedupe no longer throws (ON CONFLICT) */
        }
      }
    } else if (o.collectedAt > ladderAt) {
      // Collected LATE (after the ladder clock) — record with delayMinutes,
      // or update the existing still-uncollected row with the final delay.
      const delayMinutes = Math.max(1, Math.round((o.collectedAt.getTime() - ladderAt.getTime()) / 60_000));
      const updated = await db.sellerPerformanceEvent.updateMany({
        where: { orderId: o.id, type: "late_collection", delayMinutes: null },
        data: { delayMinutes },
      });
      if (updated.count > 0) {
        stats.lateCollectionUpdated++;
      } else {
        try {
          const inserted = await recordSellerPerformanceEvent({
            sellerId,
            storeId: o.storeId,
            type: "late_collection",
            orderId: o.id,
            orderNumber: o.orderNumber,
            delayMinutes,
            evidenceJson: toJson({ ladderAt: ladderAt.toISOString(), collectedAt: o.collectedAt.toISOString() }),
          });
          if (inserted) stats.lateCollectionNew++;
        } catch {
          /* unexpected failure — dedupe no longer throws (ON CONFLICT) */
        }
      }
    }
  }

  // ------------------------------------------------------------------ (3)
  // missed_fulfilment_protection — an admin-path (C4b) request exists on an
  // order: the protection actually engaged. (The BUYER route creates the
  // request; THIS sweep records the seller-side consequence — keeping the
  // frozen "no cron writes ReturnRequest/Refund" invariant intact.)
  const protectedOrders = await db.returnRequest.findMany({
    where: { type: "cancel", status: "admin_review" },
    select: { id: true, orderId: true, orderNumber: true, storeId: true, order: { select: { store: { select: { sellerId: true } } } } },
    take: BATCH,
  });
  for (const r of protectedOrders) {
    const sellerId = r.order?.store?.sellerId;
    if (!sellerId) continue;
    try {
      const inserted = await recordSellerPerformanceEvent({
        sellerId,
        storeId: r.storeId,
        type: "missed_fulfilment_protection",
        orderId: r.orderId,
        orderNumber: r.orderNumber,
        evidenceJson: toJson({ returnRequestId: r.id, detectedAt: now.toISOString() }),
      });
      if (inserted) stats.missedProtection++;
    } catch {
      /* unexpected failure — dedupe no longer throws (ON CONFLICT) */
    }
  }

  // ------------------------------------------------------------------ (4)
  // Non-delivery watchdog (Q1 package — ALERT-ONLY): collected but not
  // delivered, no tracking progress for cfg.watchdogStallDays, or courier
  // RETURNED. Writes an ActivityLog alert row, throttled to one per order
  // per 24h (checked against the previous alert row). Never anything more.
  const stallCutoff = new Date(now.getTime() - cfg.watchdogStallDays * 86_400_000);
  const inFlight = await db.shipment.findMany({
    where: {
      status: { in: ["PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "RETURNED", "EXCEPTION"] },
    },
    select: {
      id: true, orderId: true, status: true, lastSyncedAt: true,
      events: { orderBy: { occurredAt: "desc" }, take: 1, select: { occurredAt: true, source: true } },
      order: { select: { orderNumber: true, status: true, collectedAt: true } },
    },
    take: BATCH,
  });
  for (const s of inFlight) {
    if (!s.order || s.order.collectedAt == null) continue;
    const lastEventAt = s.events[0]?.occurredAt ?? s.lastSyncedAt;
    const stalled = s.status !== "RETURNED" && s.status !== "EXCEPTION" && lastEventAt != null && lastEventAt < stallCutoff;
    const returnedOrException = s.status === "RETURNED" || s.status === "EXCEPTION";
    if (!stalled && !returnedOrException) continue;
    // Throttle: one watchdog alert per order per 24h.
    const since = new Date(now.getTime() - 24 * 3600_000);
    const recent = await db.activityLog.findFirst({
      where: { action: "watchdog.parcel_stalled", entityId: s.orderId, createdAt: { gt: since } },
      select: { id: true },
    });
    if (recent) continue;
    await db.activityLog.create({
      data: {
        actorType: "system",
        actorId: null,
        actorLabel: "fulfilment-watch",
        action: "watchdog.parcel_stalled",
        entityType: "order",
        entityId: s.orderId,
        metaJson: toJson({
          orderNumber: s.order.orderNumber,
          shipmentStatus: s.status,
          lastProgressAt: lastEventAt ? lastEventAt.toISOString() : null,
          kind: returnedOrException ? "courier_returned_or_exception" : "no_progress",
          stallDays: cfg.watchdogStallDays,
          note: "Alert-only: the watchdog never cancels, never moves money. Admin: review the courier's records; the buyer's order page offers a mediation entry on flagged orders.",
        }),
      },
    });
    stats.watchdogAlerts++;
  }

  // ------------------------------------------------------------------ (5)
  // Courier-outage auto-waive — operator-marked outage window (+24h tail):
  // collection violations whose createdAt falls inside the window are waived
  // automatically with the documented reason. Honest by design: the sandbox's
  // mock courier is in-process and cannot go down, so the window is set by an
  // operator (Admin → Settings, key `cron.fulfilment_watch.outage`,
  // {"from": "...", "to": "..."}), never guessed by automation.
  const outageRow = await db.setting.findUnique({ where: { key: OUTAGE_KEY } });
  if (outageRow) {
    try {
      const w = JSON.parse(outageRow.valueJson) as { from?: string; to?: string };
      if (w.from && w.to) {
        const from = new Date(w.from);
        // +24h tail after the outage ends (spec §4.4.3).
        const to = new Date(new Date(w.to).getTime() + 24 * 3600_000);
        if (!Number.isNaN(from.getTime()) && !Number.isNaN(to.getTime()) && now >= from) {
          const waiveEnd = now < to ? now : to;
          const waived = await db.sellerPerformanceEvent.updateMany({
            where: {
              type: { in: ["late_collection", "order_not_acknowledged"] },
              waivedAt: null,
              createdAt: { gte: from, lte: waiveEnd },
            },
            data: { waivedAt: new Date(), waivedBy: "system:courier_outage", waivedReason: "Courier-integration outage window (auto-waived +24h tail)" },
          });
          stats.outageWaived = waived.count;
        }
      }
    } catch {
      /* malformed outage window — ignored, never crashes the tick */
    }
  }

  await db.setting.upsert({
    where: { key: LAST_RUN_KEY },
    create: { key: LAST_RUN_KEY, valueJson: toJson({ ...stats, auth: auth.mode }) },
    update: { valueJson: toJson({ ...stats, auth: auth.mode }) },
  });

  return ok(stats);
});

export const GET = handle(async (req: Request) => {
  // C-07 fix: the GET observability surface had NO auth (every other cron GET
  // is assertCronAuth-gated) — it leaked scheduler state/timing unauthenticated.
  assertCronAuth(req);
  const row = await db.setting.findUnique({ where: { key: LAST_RUN_KEY } });
  return ok({ last: row ? JSON.parse(row.valueJson) : null });
});
