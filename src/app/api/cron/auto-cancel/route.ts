import { db } from "@/lib/db";
import { handle, ok, logActivity, notify } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { toJson, parseJson } from "@/lib/json";
import { recordSellerPerformanceEvent } from "@/lib/seller-performance-event";
import { getIntSetting, getBoolSetting } from "@/lib/setting-read";
import { computeCancelEligibleAt, loadFulfilmentPolicyConfig } from "@/lib/fulfilment-policy";
import { executeCancelRefundChain, resolveAutoProcessGrant } from "@/lib/cancel-refund-chain";
import type { AutoCancelOutcome, AutoCancelStatusData, AutoCancelThrottledData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// AUTO-CANCEL TICK (cron) — no-fulfilment enforcement rail (2026-12-21 build).
// ----------------------------------------------------------------------------
// INDUSTRY MECHANISM (Shopee/Lazada/Amazon "ship-by" enforcement, adapted to
// this platform's own clocks):
//   A paid order the seller never fulfils is force-cancelled with a FULL buyer
//   refund once the buyer-protection deadline plus a small buffer has lapsed
//   with zero fulfilment progress. The buyer's own cancel window opens FIRST
//   (cancelEligibleAt = WD+N(paidAt) + graceHours, already stamped write-once
//   at payment); the system only acts `auto_cancel_extra_days` LATER (default
//   2 days) — so a human (buyer C1/C4b or admin) always gets first chance and
//   the rail is the backstop, never the aggressor. Total ≈ 4-6 calendar days,
//   inside the Shopee MY 2-7 day ship-by band.
//
// WHY THIS IS SAFE (no new money code — the whole money path is the EXISTING
// audited chain):
//   • The cancel + refund run through executeCancelRefundChain (the ONE C3
//     implementation): CAS claim from paid|processing + collectedAt-null gate,
//     history row, restock + InventoryLog, voucher restore, Refund row
//     auto-approved, auto-PROCESS via processRefundCore (ledger T5 reversal,
//     affiliate/commission/shipping reversals, PaymentIntent flip) behind the
//     SAME kill-switch (orders.self_cancel_auto_refund) + PSP interlock.
//   • Degradation semantics are the chain's own: kill-switch/interlock/
//     wallet-shortfall → cancel stands, refund waits in the admin queue
//     (never move money you cannot cover).
//
// ANTI-EXPLOIT / GAP RULES (each maps to a candidate filter or CAS gate):
//   1. Courier handover closes the window (industry "first scan"): candidates
//      require trackingNumber null, collectedAt null, no shipment in a
//      blocking status, status in paid|processing — a genuinely shipped order
//      (status "shipped") is NEVER auto-cancelled. The chain's CAS re-checks
//      collectedAt IS NULL under the row lock, so a last-second courier pickup
//      serializes safely (either the pickup won → CAS lost, or we won first).
//   2. Packed-but-never-shipped (fulfilledAt set, tracking null) IS cancellable
//      — packing alone is not fulfilment progress in any marketplace.
//   3. Legacy gap closed: orders paid before the clock-stamping build
//      (cancelEligibleAt NULL) get their deadline COMPUTED from paidAt with
//      the same working-day math — no unfulfilled paid order survives forever.
//   4. Human queues own their cases: orders with an open ReturnRequest (any
//      type) or an open Refund (requested/approved) are excluded — the admin/
//      seller queue is already working them.
//   5. Disputes excluded (disputedFlag) — mirrors the settlement-maturity rail.
//   6. Idempotency: candidate filter excludes cancelled/refunded statuses, the
//     chain CAS-claims, and the ledger T5 has dedupKey refund:refund:{refundId}
//     — a re-run over the same window is a no-op.
//   7. Seller accountability: a missed_fulfilment_protection
//     SellerPerformanceEvent is recorded (unique [orderId,type] — a P2002
//     collision with an existing fulfilment-watch event is skipped, the demerit
//     already exists).
//
// Durable-tick pattern shared with order-maintenance: outcome recorded in
// Setting cron.auto_cancel.last; cron-auth guarded; globalThis self-throttle
// (60s — cancels are heavier transactions than status flips); bounded batch
// (20/tick) so one tick can never monopolise the DB pool.
// ============================================================================

const LAST_RUN_KEY = "cron.auto_cancel.last";
const STAMPED_BATCH = 10;
const LEGACY_BATCH = 10;
const THROTTLE_MS = 60_000;
/** Legacy pre-filter bound (paidAt) — any order with a null cancelEligibleAt
 *  predates the 2026-12-12 clock build, so 2 days safely bounds the scan while
 *  the exact per-order deadline is computed in code right after. */
const LEGACY_PAID_FLOOR_DAYS = 2;

const OPEN_REQUEST_STATUSES = ["requested", "info_requested", "escalated", "admin_review", "awaiting_return", "inspecting"];
const BLOCKING_SHIPMENT_STATUSES = ["PENDING_BOOKING", "BOOKED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];

export const POST = handle(async (req: Request) => {
  const auth = assertCronAuth(req);

  // In-process throttle (globalThis — Turbopack duplicates module instances).
  const g = globalThis as Record<string, unknown>;
  const last = typeof g.__autoCancelAt === "number" ? g.__autoCancelAt : 0;
  const now = Date.now();
  if (now - last < THROTTLE_MS) {
    const throttled: AutoCancelThrottledData = { throttled: true, skippedForMs: THROTTLE_MS - (now - last), auth: auth.mode };
    return ok(throttled);
  }
  g.__autoCancelAt = now;

  const t0 = performance.now();

  const extraDays = await getIntSetting("fulfilment.auto_cancel_extra_days", 2);
  const enabled = await getBoolSetting("fulfilment.auto_cancel_enabled", true);

  if (!enabled) {
    const payload: AutoCancelOutcome = {
      ranAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - t0),
      disabled: true,
      autoCancel: { candidates: 0, cancelled: 0, refundsProcessed: 0, degraded: 0, casLost: 0, cutoff: new Date(now - extraDays * 86_400_000).toISOString(), extraDays },
      errors: [],
      auth: auth.mode,
    };
    await db.setting.upsert({
      where: { key: LAST_RUN_KEY },
      create: { key: LAST_RUN_KEY, valueJson: toJson(payload), description: "Auto-cancel tick — last run outcome (rail disabled)" },
      update: { valueJson: toJson(payload) },
    });
    return ok(payload);
  }

  // Working-day config for the LEGACY deadline computation (stamped orders
  // carry their deadline in the row itself).
  const cfg = await loadFulfilmentPolicyConfig();
  const grant = await resolveAutoProcessGrant();

  const base = {
    status: { in: ["paid", "processing"] },
    paidAt: { not: null },
    cancelledAt: null,
    disputedFlag: false,
    collectedAt: null,
    trackingNumber: null,
    returnRequests: { none: { status: { in: OPEN_REQUEST_STATUSES } } },
    refunds: { none: { status: { in: ["requested", "approved"] } } },
    // Courier handover closes the window (industry "first scan" rule).
    OR: [{ shipment: null }, { shipment: { status: { notIn: BLOCKING_SHIPMENT_STATUSES } } }],
  };
  const orderSelect = {
    id: true, orderNumber: true, status: true, totalMinor: true, currency: true,
    customerEmail: true, storeId: true, paidAt: true, cancelEligibleAt: true,
    store: { select: { sellerId: true, seller: { select: { email: true, wallet: { select: { id: true } } } } } },
  } as const;

  const cutoff = new Date(now - extraDays * 86_400_000);
  const [stamped, legacy] = await Promise.all([
    db.order.findMany({ where: { ...base, cancelEligibleAt: { lt: cutoff } }, select: orderSelect, orderBy: { cancelEligibleAt: "asc" }, take: STAMPED_BATCH }),
    db.order.findMany({ where: { ...base, cancelEligibleAt: null, paidAt: { lt: new Date(now - LEGACY_PAID_FLOOR_DAYS * 86_400_000) } }, select: orderSelect, orderBy: { paidAt: "asc" }, take: LEGACY_BATCH }),
  ]);

  // Legacy deadline is computed (not stored) — filter to actually-overdue.
  const legacyOverdue = legacy.filter((o) => {
    if (!o.paidAt) return false;
    const deadline = computeCancelEligibleAt(o.paidAt, cfg).getTime() + extraDays * 86_400_000;
    return deadline < now;
  });

  const candidates = [...stamped, ...legacyOverdue];
  let cancelled = 0;
  let refundsProcessed = 0;
  let degraded = 0;
  let casLost = 0;
  const errors: string[] = [];

  for (const o of candidates) {
    try {
      const seller = o.store.seller; // Seller | null (relation is optional)
      const sellerEmail = seller?.email ?? null;
      const walletId = seller?.wallet?.id ?? null;
      const deadlineDate = o.cancelEligibleAt ?? (o.paidAt ? computeCancelEligibleAt(o.paidAt, cfg) : null);
      const deadlineStr = deadlineDate ? deadlineDate.toISOString().slice(0, 10) : "n/a";
      // SPECIAL REMARK (the user-facing marker of this specific event):
      // recorded on OrderStatusHistory + Refund.reason + ActivityLog meta.
      const note =
        `Auto-cancel — no fulfilment on paid order: the seller did not fulfil within the buyer-protection window ` +
        `(deadline ${deadlineStr}${extraDays > 0 ? ` + ${extraDays}-day auto-cancel buffer` : ""}); ` +
        `full refund to buyer issued automatically. [AUTO_CANCEL_NO_FULFILMENT]`;

      const result = await executeCancelRefundChain({
        order: {
          id: o.id,
          orderNumber: o.orderNumber,
          status: o.status,
          totalMinor: o.totalMinor,
          currency: o.currency,
          customerEmail: o.customerEmail,
          storeId: o.storeId,
        },
        actor: "system:auto_cancel",
        note,
        requestedBy: "system",
        allowAutoProcess: grant.allow,
        degradeReason: grant.reason ?? undefined,
        walletId,
        casStatuses: ["paid", "processing"],
        requireUncollected: true,
      });

      if (!result.cancelled) {
        // CAS lost — a concurrent seller transition won the row; the next tick
        // simply won't see the order again (it moved out of paid|processing).
        casLost++;
        continue;
      }
      cancelled++;
      if (result.refundStatus === "processed") refundsProcessed++;
      else if (result.degradedReason) degraded++;

      // --- Accountability: the seller demerit for the missed fulfilment. ---
      // (A store without a seller row cannot take a demerit — skip it.)
      if (o.store.sellerId) {
        try {
          // ON CONFLICT ("orderId","type") DO NOTHING — the fulfilment-watch
          // sweep may already have recorded this demerit for the same order;
          // a duplicate is silently not inserted (no DB error, nothing logged
          // server-side), so this needs no counting and no unique-violation
          // catch. The catch below only preserves the previous swallow-all
          // contract for genuinely unexpected failures.
          await recordSellerPerformanceEvent({
            sellerId: o.store.sellerId,
            storeId: o.storeId,
            type: "missed_fulfilment_protection",
            orderId: o.id,
            orderNumber: o.orderNumber,
            evidenceJson: JSON.stringify({
              rail: "auto-cancel",
              deadline: deadlineStr,
              extraDays,
              refundId: result.refundId,
              refundStatus: result.refundStatus,
              degradedReason: result.degradedReason,
              note: "Paid order auto-cancelled for no fulfilment; full buyer refund issued.",
            }),
          });
        } catch {
          // unexpected failure — same swallow contract as before.
        }
      }

      // --- Audit + notifications (log rows only, deduped). ---
      await logActivity({
        actorType: "system",
        actorLabel: "auto-cancel",
        action: "order.auto_cancelled",
        entityType: "order",
        entityId: o.id,
        meta: {
          orderNumber: o.orderNumber,
          deadline: deadlineStr,
          extraDays,
          refundId: result.refundId,
          refundStatus: result.refundStatus,
          degradedReason: result.degradedReason,
          restockedItems: result.restockedItems,
        },
      }).catch(() => undefined);

      await notify({
        event: "order.auto_cancelled",
        channel: "email",
        recipient: o.customerEmail,
        subject: `Order ${o.orderNumber} auto-cancelled (no fulfilment) — full refund ${result.refundStatus === "processed" ? "processed" : "pending admin processing"}`,
        dedupKey: `auto_cancel:${o.id}`,
      }).catch(() => undefined);
      if (sellerEmail) {
        await notify({
          event: "order.auto_cancelled",
          channel: "email",
          recipient: sellerEmail,
          subject: `Order ${o.orderNumber} auto-cancelled for missed fulfilment — refund issued to the buyer`,
          dedupKey: `auto_cancel_seller:${o.id}`,
        }).catch(() => undefined);
      }
    } catch (e) {
      // One failing order must not hide the rest of the batch.
      errors.push(`${o.orderNumber}:${e instanceof Error ? e.message.slice(0, 80) : String(e).slice(0, 80)}`);
    }
  }

  const payload: AutoCancelOutcome = {
    ranAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    autoCancel: { candidates: candidates.length, cancelled, refundsProcessed, degraded, casLost, cutoff: cutoff.toISOString(), extraDays },
    errors: errors.slice(0, 10),
    auth: auth.mode,
  };
  await db.setting.upsert({
    where: { key: LAST_RUN_KEY },
    create: { key: LAST_RUN_KEY, valueJson: toJson(payload), description: "Auto-cancel tick — last run outcome (no-fulfilment paid orders: force-cancel + full buyer refund)" },
    update: { valueJson: toJson(payload) },
  });

  return ok(payload);
});

// GET — operator observability without triggering a tick (cron-auth guarded).
export const GET = handle(async (req: Request) => {
  assertCronAuth(req);
  const row = await db.setting.findUnique({ where: { key: LAST_RUN_KEY } });
  const [extraDays, cfg] = await Promise.all([getIntSetting("fulfilment.auto_cancel_extra_days", 2), loadFulfilmentPolicyConfig()]);
  const now = Date.now();
  const cutoff = new Date(now - extraDays * 86_400_000);
  const [stampedCount, legacyPool] = await Promise.all([
    db.order.count({
      where: {
        status: { in: ["paid", "processing"] }, paidAt: { not: null }, cancelledAt: null, disputedFlag: false,
        collectedAt: null, trackingNumber: null,
        returnRequests: { none: { status: { in: OPEN_REQUEST_STATUSES } } },
        refunds: { none: { status: { in: ["requested", "approved"] } } },
        OR: [{ shipment: null }, { shipment: { status: { notIn: BLOCKING_SHIPMENT_STATUSES } } }],
        cancelEligibleAt: { lt: cutoff },
      },
    }),
    db.order.findMany({
      where: {
        status: { in: ["paid", "processing"] }, cancelledAt: null, disputedFlag: false,
        collectedAt: null, trackingNumber: null, cancelEligibleAt: null,
        paidAt: { lt: new Date(now - LEGACY_PAID_FLOOR_DAYS * 86_400_000) },
        returnRequests: { none: { status: { in: OPEN_REQUEST_STATUSES } } },
        refunds: { none: { status: { in: ["requested", "approved"] } } },
        OR: [{ shipment: null }, { shipment: { status: { notIn: BLOCKING_SHIPMENT_STATUSES } } }],
      },
      select: { paidAt: true },
      take: 200,
    }),
  ]);
  const legacyCount = legacyPool.filter((o) => o.paidAt && computeCancelEligibleAt(o.paidAt, cfg).getTime() + extraDays * 86_400_000 < now).length;
  const status: AutoCancelStatusData = {
    lastRun: parseJson<AutoCancelOutcome | null>(row?.valueJson ?? null, null),
    backlog: stampedCount + legacyCount,
  };
  return ok(status);
});
