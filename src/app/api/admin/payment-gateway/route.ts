import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import {
  PSP_SPLIT_CANDIDATES,
  PSP_SPLIT_SETTING_KEYS,
  PSP_MOCK_ENABLED_SETTING_KEY,
  mockPspAllowed,
} from "@/lib/psp";
import { resolvePayoutMode } from "@/lib/psp-adapter";
import { listPspCredentialRows, pspVaultConfigured } from "@/lib/psp-credential-vault";
import { getPspAvailability } from "@/lib/psp-availability";
import { CHECKOUT_PAYMENT_METHODS, CHECKOUT_METHOD_PSP, filterMethodsByAvailability } from "@/lib/payment-methods";
import { parseMaybeJson } from "@/app/api/admin/_helpers";
import type { PaymentGatewayData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/payment-gateway — the Payment Gateway console feed (2026-12-11).
// ----------------------------------------------------------------------------
// One aggregated READ for the admin "Payment Gateway" view (Finance group):
// environment & rails state, buyer-facing checkout methods (F-14 single source),
// provider adapter registry (split candidates + env-key presence, NEVER the
// values), payout rails (mode + batch counts), the dormant split-settlement
// scaffold, inbound PSP webhook delivery health (PaymentWebhookLog) and recent
// gateway activity (PaymentGroup checkouts).
//
// RBAC: viewing is the requireAdmin surface (every admin role — same tier as
// the psp-settings / settings GETs; this exposes operational STATUS only, no
// secrets, no PII beyond internal refs). Every WRITE stays behind its existing
// capped endpoint: /api/admin/settings PUT (settings.manage, superadmin) for
// the rail keys and /api/admin/commission/psp-settings PUT (commission.manage)
// for the split scaffold — this route is read-only by design.
// ============================================================================

/** Adapter env-key PRESENCE per candidate id — booleans only, values never
 *  leave the server. null = no adapter scaffold exists to configure. */
function adapterEnvConfigured(id: string): boolean | null {
  if (id === "mock") return true; // sandbox rails — always "configured"
  if (id === "stripe_my") {
    // Mirror of src/lib/psp-adapters/stripe-my.ts isStripeConfigured().
    return Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET);
  }
  // curlec / ipay88 — production candidates, no adapter scaffold yet.
  return null;
}

export const GET = handle(async () => {
  await requireAdmin();

  const [
    mockAllowed,
    payoutMode,
    mockRow,
    autoSettleRow,
    splitProviderRow,
    lastSettlement,
    webhookCounts,
    recentWebhooks,
    recentGroups,
    groupCounts,
    payoutCounts,
    credentialRows,
    availability,
  ] = await Promise.all([
    mockPspAllowed(),
    resolvePayoutMode(),
    db.setting.findUnique({ where: { key: PSP_MOCK_ENABLED_SETTING_KEY } }),
    db.setting.findUnique({ where: { key: PSP_SPLIT_SETTING_KEYS.autoSettle } }),
    db.setting.findUnique({ where: { key: PSP_SPLIT_SETTING_KEYS.provider } }),
    db.ledgerTransaction.findFirst({
      where: { txnType: "gateway_settlement" },
      orderBy: { occurredAt: "desc" },
      include: { lines: { select: { amountMinor: true, direction: true } } },
    }),
    db.paymentWebhookLog.groupBy({ by: ["signatureValid", "processed"], _count: { _all: true } }),
    db.paymentWebhookLog.findMany({
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { provider: true, providerRef: true, eventType: true, signatureValid: true, processed: true, createdAt: true },
    }),
    db.paymentGroup.findMany({
      orderBy: { createdAt: "desc" },
      take: 8,
      select: { ref: true, provider: true, status: true, totalMinor: true, pspFeeMinor: true, createdAt: true, paidAt: true },
    }),
    db.paymentGroup.groupBy({ by: ["status"], _count: { _all: true } }),
    db.payout.groupBy({ by: ["status"], _count: { _all: true } }),
    // Masked vault rows (no decrypt, no secrets) — the staged-credential
    // status surfaced on the console and the adapter registry badges.
    listPspCredentialRows(),
    // Runtime per-PSP switches (Setting payments.providers.availability).
    getPspAvailability(),
  ]);

  // Webhook delivery health — three buckets over the same table:
  //   processed  = signature-valid AND processed (the healthy rail)
  //   rejected   = signature INVALID (dropped deliveries — surfaced loudly)
  //   pending    = valid but not yet processed (replay/sweep queue)
  let totalProcessed = 0;
  let totalRejected = 0;
  let totalPending = 0;
  for (const bucket of webhookCounts) {
    const n = bucket._count._all;
    if (!bucket.signatureValid) totalRejected += n;
    else if (bucket.processed) totalProcessed += n;
    else totalPending += n;
  }

  const payload: PaymentGatewayData = {
    environment: {
      nodeEnv: process.env.NODE_ENV ?? "development",
      mockRailsAllowed: mockAllowed,
      mockEnabledSetting: mockRow ? parseMaybeJson<boolean>(mockRow.valueJson, false) === true : null,
    },
    checkoutMethods: CHECKOUT_PAYMENT_METHODS.map((m) => ({
      id: m.id,
      label: m.label,
      psp: CHECKOUT_METHOD_PSP[m.id],
      buyerVisible: availability[CHECKOUT_METHOD_PSP[m.id]] === true,
    })),
    providers: PSP_SPLIT_CANDIDATES.map((c) => ({
      id: c.id,
      label: c.label,
      note: c.note,
      awaitingAdapter: c.awaitingAdapter,
      envConfigured: adapterEnvConfigured(c.id),
      credentials: credentialRows
        .filter((r) => r.provider === c.id)
        .map((r) => ({ environment: r.environment, status: r.status })),
      enabled: availability[c.id] === true,
    })),
    /** The exact list /api/checkout/methods serves buyers right now. */
    buyerVisibleMethods: filterMethodsByAvailability(availability).map((m) => ({ id: m.id, label: m.label })),
    payoutRails: {
      mode: payoutMode,
      payoutCounts: payoutCounts.map((p) => ({ status: p.status, count: p._count._all })),
    },
    split: {
      autoSettle: parseMaybeJson<boolean>(autoSettleRow?.valueJson, false) ?? false,
      provider: parseMaybeJson<string>(splitProviderRow?.valueJson, "mock") ?? "mock",
      webhookPath: "/api/webhooks/payments/{provider}",
      lastSettlement: lastSettlement
        ? {
            description: lastSettlement.description ?? "Gateway settlement",
            occurredAt: lastSettlement.occurredAt.toISOString(),
            amountMinor: lastSettlement.lines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0),
          }
        : null,
    },
    webhooks: {
      totalProcessed,
      totalRejected,
      totalPending,
      lastEventAt: recentWebhooks[0]?.createdAt.toISOString() ?? null,
      recent: recentWebhooks.map((w) => ({
        provider: w.provider,
        providerRef: w.providerRef,
        eventType: w.eventType,
        signatureValid: w.signatureValid,
        processed: w.processed,
        createdAt: w.createdAt.toISOString(),
      })),
    },
    activity: {
      groups: recentGroups.map((g) => ({
        ref: g.ref,
        provider: g.provider,
        status: g.status,
        totalMinor: g.totalMinor,
        pspFeeMinor: g.pspFeeMinor,
        createdAt: g.createdAt.toISOString(),
        paidAt: g.paidAt?.toISOString() ?? null,
      })),
      statusCounts: groupCounts.map((g) => ({ status: g.status, count: g._count._all })),
    },
    credentials: {
      vaultConfigured: pspVaultConfigured(),
      rows: credentialRows,
    },
  };
  return ok(payload);
});
