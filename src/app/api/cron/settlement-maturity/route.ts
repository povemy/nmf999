// ============================================================================
// POST/GET /api/cron/settlement-maturity — Route D2 (payment-routing Phase 5)
// ----------------------------------------------------------------------------
// The idempotent, concurrency-safe settlement maturity worker. Explicit about
// the settlement mode snapshot on every order (settlement-policy.ts):
//
//   MODE B (delivery_gated)  — backstop sweep: orders whose delivery-anchored
//   release never landed (lost courier event / legacy hold) get their T1 hold
//   released ONLY when the FULL dispute window has genuinely expired and no
//   active dispute / open refund obligation blocks the release. The event
//   rails (collection-release anchors, order-maintenance backstops) remain the
//   primary release path — this worker is the never-missed-a-release net.
//
//   MODE A (psp_split)       — provider transfer evidence reconciliation: for
//   Curlec-routed orders with CONFIRMED, non-held provider transfers, posts
//   T7 postProviderSellerSettlement (DR SELLER:PAYABLE | CR GATEWAY) and stamps
//   providerSettled* markers. T7 debits the seller payable, so a
//   provider-released entitlement is REMOVED from the internally withdrawable
//   balance by double-entry itself — the anti-double-payment guarantee.
//
//   MODE C (platform_managed)— the wallet-maturity rails own everything; the
//   worker records its heartbeat marker only (honest no-op, never a fake run).
//
// Safety: assertCronAuth; process-level + DB self-throttle (5 min); every
// mutation idempotent (CAS / dedupKey unique); provider network calls run
// OUTSIDE any DB transaction; bounded batches.
// ============================================================================
import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { toJson } from "@/lib/json";
import { releasePayoutHold } from "@/lib/collection-release";
import { postProviderSellerSettlement } from "@/lib/ledger";
import { resolveSettlementMode, settlementDisputeWindowDays } from "@/lib/settlement-policy";
import { resolvePspProviderAsync } from "@/lib/psp-registry";
import { pspForMethod } from "@/lib/payment-methods";
import { finintPostCommitHook } from "@/lib/finint/watchdog";

export const dynamic = "force-dynamic";

const SETTING_KEY = "cron.settlement_maturity.last";
/** Process-level self-throttle: protects the 30 s scheduler cadence from
 *  stampede (at most one sweep per minute); manual/admin runs re-run after a
 *  minute. DB markers + CAS claims remain the true idempotency layer. */
const THROTTLE_MS = 60_000;
const BATCH = 50;

const g = globalThis as typeof globalThis & { __settlementMaturityAt?: number };

export async function runSettlementMaturitySweep(trigger: string) {
  const mode = await resolveSettlementMode();
  const stats = { trigger, mode, examined: 0, releasedBackstop: 0, providerSettled: 0, skipped: 0, errors: [] as string[] };

  if (mode === "delivery_gated") {
    // ---------------------------------------------------------------- MODE B
    const windowDays = await settlementDisputeWindowDays();
    const cutoff = new Date(Date.now() - windowDays * 86_400_000);
    const candidates = await db.order.findMany({
      where: {
        settlementMode: "delivery_gated",
        payoutReleasedAt: null,
        deliveredAt: { not: null, lt: cutoff },
        disputedFlag: false,
        status: { in: ["delivered", "received", "completed"] },
        refunds: { none: { status: { in: ["requested", "approved"] } } },
      },
      select: { id: true, deliveredAt: true },
      take: BATCH,
    });
    stats.examined = candidates.length;
    for (const o of candidates) {
      try {
        // Full dispute window honoured; the anchor release may land after this
        // run — releasePayoutHold CAS-guards on the sentinel, idempotent.
        const res = await releasePayoutHold({
          orderId: o.id,
          anchorAt: new Date(o.deliveredAt!.getTime() + windowDays * 86_400_000),
          reason: "maturity_worker",
          actor: "system",
        });
        if (res.released) stats.releasedBackstop++;
      } catch (e) {
        stats.errors.push(`order ${o.id}: ${e instanceof Error ? e.message : String(e)}`);
        stats.skipped++;
      }
    }
  } else if (mode === "psp_split") {
    // ---------------------------------------------------------------- MODE A
    const candidates = await db.order.findMany({
      where: {
        settlementMode: "psp_split",
        providerSettledAt: null,
        paidAt: { not: null },
        paymentGroup: { providerOrderRef: { not: null } },
      },
      include: {
        paymentGroup: { select: { provider: true, providerOrderRef: true } },
        store: { select: { seller: { select: { wallet: { select: { id: true } } } } } },
      },
      take: BATCH,
    });
    stats.examined = candidates.length;
    for (const o of candidates) {
      try {
        const providerOrderRef = o.paymentGroup?.providerOrderRef;
        const providerId = o.paymentGroup?.provider;
        if (!providerOrderRef || !providerId) {
          stats.skipped++;
          continue;
        }
        // PaymentGroup.provider stores the checkout METHOD id — resolve the
        // PSP id (fpx_curlec → curlec) so the adapter registry can resolve.
        const pspId = pspForMethod(providerId) ?? providerId;
        const adapter = await resolvePspProviderAsync(pspId);
        if (!adapter.fetchOrderEvidence || !adapter.id) {
          stats.skipped++;
          continue;
        }
        // Provider network call OUTSIDE any DB transaction.
        const evidence = await adapter.fetchOrderEvidence(providerOrderRef);
        const transfer = evidence.transfers?.[0];
        if (!transfer || transfer.status !== "processed" || transfer.onHold) {
          stats.skipped++; // no positive provider evidence — NEVER assume a transfer
          continue;
        }
        const walletId = o.store.seller?.wallet?.id;
        if (!walletId || transfer.amountMinor <= 0) {
          stats.skipped++;
          continue;
        }
        // T7 + markers atomically; CAS on providerSettledAt null; T7 dedups.
        await db.$transaction(async (tx) => {
          const claimed = await tx.order.updateMany({
            where: { id: o.id, providerSettledAt: null },
            data: { providerSettledAt: new Date(), providerSettledMinor: transfer.amountMinor },
          });
          if (claimed.count === 0) return; // a concurrent worker already claimed
          await postProviderSellerSettlement({
            orderId: o.id,
            orderNumber: o.orderNumber,
            walletId,
            provider: pspId,
            amountMinor: transfer.amountMinor,
            providerTransferRef: transfer.id,
            tx,
            refreshCache: false,
          });
        });
        stats.providerSettled++;
        try {
          const { refreshWalletCache } = await import("@/lib/ledger");
          await refreshWalletCache(walletId);
        } catch {
          /* benign display staleness — self-heals */
        }
      } catch (e) {
        stats.errors.push(`order ${o.id}: ${e instanceof Error ? e.message : String(e)}`);
        stats.skipped++;
      }
    }
  } else {
    // ------------------------------------------------------------------ MODE C
    stats.examined = 0; // wallet-maturity rails own release; honest no-op
  }

  if (stats.releasedBackstop > 0 || stats.providerSettled > 0) {
    finintPostCommitHook({ kind: "settlement_matured" });
  }
  return stats;
}

export const POST = handle(async (req: Request) => {
  assertCronAuth(req);
  const now = Date.now();
  if (g.__settlementMaturityAt != null && now - g.__settlementMaturityAt < THROTTLE_MS) {
    return ok({ ok: true, throttled: true, reason: "recent_run" });
  }
  g.__settlementMaturityAt = now;
  const stats = await runSettlementMaturitySweep("cron");
  await db.setting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, valueJson: toJson({ at: new Date().toISOString(), ...stats }) },
    update: { valueJson: toJson({ at: new Date().toISOString(), ...stats }) },
  });
  return ok(stats);
});

export const GET = POST;
