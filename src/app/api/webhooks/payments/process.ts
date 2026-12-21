// ============================================================================
// Shared payment-webhook verification + processing.
// Used by POST /api/webhooks/payments/[provider] AND POST /api/checkout/payments/[ref]/simulate
// (sandbox mock) AND POST /api/webhooks/payments/payout-simulate (sandbox mock,
// payout lifecycle). HMAC secret NEVER leaves the server.
//
// PAYMENT MODEL — OPTION B (approved): one PSP charge per checkout. A licensed
// payment service provider (sandbox: the "mock" provider via /simulate — see
// src/lib/psp.ts) collects a SINGLE buyer payment for a PaymentGroup covering
// N per-seller orders, deducts the platform's application fee (commission)
// at payment time and settles each seller their share. NOMOFEE NEVER TAKES
// CUSTODY OF BUYER FUNDS — the ledger T1 postings below are the platform's
// ACCOUNTING MIRROR of the PSP's per-seller balances (bookkeeping that feeds
// seller dashboards + the payout pipeline), not escrow.
// (Historical note: first built as "Option A" collect-then-disburse; the data
// model is identical under Option B — only custody semantics changed.)
//
// FIN-2b HARDENING (this revision):
//   • secret from PSP_WEBHOOK_SECRET env (sandbox fallback documented below)
//   • timing-safe signature compare (safeEqual, lib/secretbox.ts)
//   • ±10 min timestamp acceptance window → 400 STALE_EVENT (replay guard)
//   • PSP_PROVIDERS[id].sandboxOnly enforced (403 in production)
//   • success paths are CLAIM-FIRST + Serializable: one conditional updateMany
//     serializes concurrent deliveries; only the winner moves money
//   • inbound payout.succeeded / payout.failed events drive the payout
//     lifecycle (T4/T4f) with the same claim pattern
//   • optional T2 auto-settle after success (setting psp.split.auto_settle)
//   • notifications carry stable dedupKeys (unique (channel, dedupKey))
//   • webhook rows are ALWAYS logged first (log-then-verify order preserved)
// ============================================================================
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { safeEqual } from "@/lib/secretbox";
import { hmacSha256Hex } from "@/lib/password";
import { transitionOrder, dispatchStoreWebhooks, notify, logActivity } from "@/lib/api";
import { evaluateOrderRisk } from "@/lib/fraud-baseline";
import { getCommissionSettings } from "@/lib/commission";
import { loadFulfilmentPolicyConfig, computeCancelEligibleAt, computeAcknowledgementDueAt } from "@/lib/fulfilment-policy";
import { holdUntilForNewOrder, type HoldReleaseRule } from "@/lib/collection-release";
import { resolveSettlementMode } from "@/lib/settlement-policy";
import { divHalfUp } from "@/lib/money";
import { postOrderPaid, postGatewaySettlement, postPayoutConfirmed, postPayoutFailed, refreshWalletCache, AUTO_SETTLE_SETTING_KEY } from "@/lib/ledger";
import { ensureShippingReserve } from "@/lib/shipping-reserve";
import { finintPostCommitHook } from "@/lib/finint/watchdog";
import { postAffiliateCommissionsForOrder } from "@/lib/affiliate";
import { assertTransition } from "@/lib/payout-state";
import { withSerializableTxRetry } from "@/lib/tx-retry";
import { admissionGate } from "@/lib/admission";
import { resolvePspProvider, mockPspAllowed } from "@/lib/psp";
import { resolvePspProviderAsync, hasProductionAdapter } from "@/lib/psp-registry";
import { pspForMethod } from "@/lib/payment-methods";
import { recordLatePaymentObligation } from "@/lib/psp-refund";
import { INTENT_SUCCESS_CLAIMABLE_STATUSES } from "@/lib/payment-claim-states";
import { parseMaybeJson } from "@/app/api/admin/_helpers";
import { toJson } from "@/lib/json";
import { notifyShopperOrderConfirmed } from "@/lib/notify-shopper";
import { dispatchCanonicalEvent } from "@/lib/ad-events/outbound";

// F-04 remediation (2026-10-30): the signing secret resolves at CALL time, not
// module-load time, and FAILS CLOSED in production:
//   • production + PSP_WEBHOOK_SECRET unset → the protected endpoints reject
//     with 503 WEBHOOK_SECRET_UNSET — a public demo constant can never
//     authenticate real money events, so there is NO fallback in production.
//   • sandbox/dev (NODE_ENV !== "production") keeps the documented public
//     fallback so the mock rails (simulate endpoints, fin tests) work without
//     env setup — the fallback is intentionally public knowledge there.
// Startup validation: src/instrumentation-node.ts warns loudly in production
// when the secret is missing; this call-site gate is the enforcement.
export function webhookSecret(): string {
  const secret = process.env.PSP_WEBHOOK_SECRET;
  if (secret && secret.length > 0) return secret;
  if (process.env.NODE_ENV === "production") {
    throw new ApiError(
      503,
      "WEBHOOK_SECRET_UNSET",
      "PSP_WEBHOOK_SECRET is not configured — payment webhook processing is disabled (fail closed)"
    );
  }
  return "sm_webhook_secret_demo";
}

/** Replay-acceptance window: a correct MAC over an out-of-window timestamp is
 *  still a replay — rejected with STALE_EVENT. Simulate endpoints stamp
 *  Date.now() so sandbox flows always fall inside the window. */
export const WEBHOOK_TS_WINDOW_MS = 10 * 60_000;

/** C1.1 (Phase 2.2): internal abort signal — a member order of a PaymentGroup
 *  left `payment_pending` before the group claim could be fulfilled (expiry
 *  sweep released its stock). Thrown INSIDE the Serializable success tx so the
 *  group claim ROLLS BACK; caught by the retry loop (never retried — the
 *  condition is deterministic) and converted into the durable late-payment
 *  refund obligation + 409 ORDER_EXPIRED. Never escapes this module. */
class OrderStateAbort extends Error {}

// F-04b hardening (2026-12-21, audit finding): the MAC previously covered
// ONLY ${providerRef}.${eventType}.${amountMinor}.${ts} — the optional
// `paymentId`, `pspFeeMinor` and `reason` fields sat OUTSIDE the signature
// (a captured signature could be replayed over a body with those fields
// altered; the T8 true-up reads pspFeeMinor into the ledger and refund
// flows read reason). They are now bound into the MAC from the PARSED body
// values at both sign and verify time (a raw-body digest would be
// self-referential — the sig field itself lives in the raw body). Callers
// that sign payloads WITHOUT the extras (all existing simulate/test
// harnesses) omit the extra argument and the empty-string defaults match.
export function expectedSignature(
  providerRef: string,
  eventType: string,
  amountMinor: number,
  ts: number,
  extra?: { paymentId?: string | null; pspFeeMinor?: number | null; reason?: string | null }
): string {
  const paymentId = extra?.paymentId ?? "";
  const pspFeeMinor = extra?.pspFeeMinor ?? "";
  const reason = extra?.reason ?? "";
  return hmacSha256Hex(
    webhookSecret(),
    `${providerRef}.${eventType}.${amountMinor}.${ts}.${paymentId}.${pspFeeMinor}.${reason}`
  );
}

export type ProcessResult = {
  ok: true;
  duplicate: boolean;
  eventType: string;
  orderNumber: string;
  orderStatus: string;
  intentStatus: string;
  orderNumbers?: string[]; // OPTION A: every order paid under this group ref
  isGroup?: boolean;
  // FIN-2b inbound payout events:
  /** True when the delivery was a replay/conflict (claim lost or already
   *  applied) — answered ok so PSP retries converge; never a raw throw. */
  payoutConflict?: boolean;
  /** Payout status after processing (consumed by payout-simulate + probes). */
  payoutStatus?: string;
};

// ---------------------------------------------------------------------------
// Payout state machine: SHARED import from lib/payout-state.ts (FIN-2-a's
// single source of truth). Initially ran as a local copy under
// TODO(FIN-2-a merge) while that file was landing in parallel — swapped to the
// shared import the moment it was detected. Contract matches the checklist:
// assertTransition(from, to) throws ApiError 409 (code STATE_INVALID) on an
// illegal transition; map: requested→processing|rejected, processing→
// paid|failed, paid→returned|reversed (future, webhook-only), failed→processing.
// ---------------------------------------------------------------------------

/** FIN-1 1.6 wiring lives here: T2 auto-settle toggle. Default false = DORMANT
 *  (documented decision) — GATEWAY:* intentionally carries the unsettled PSP
 *  position until a real PSP contract exists. */
async function autoSettleEnabled(): Promise<boolean> {
  const row = await db.setting.findUnique({ where: { key: AUTO_SETTLE_SETTING_KEY } });
  return parseMaybeJson<boolean>(row?.valueJson, false) === true;
}

/**
 * Verify signature (caller may pre-compute it, as simulate does), log the raw
 * webhook, then process idempotently. Throws ApiError with proper status codes.
 *
 * RACE SAFETY (why claim-first): the success paths' FIRST write inside the
 * Serializable transaction is a CONDITIONAL updateMany (status flip guarded by
 * the pre-status). Two concurrent deliveries of the same event race on that
 * row lock; the loser matches zero rows, writes nothing and returns the
 * duplicate result — money movement, order transitions and notifications can
 * only ever run for the winner. The ledger dedupKeys (FIN-1) backstop this at
 * the posting layer, and the notification dedupKeys backstop the mail log.
 */
export async function processPaymentWebhookImpl(input: {
  provider: string;
  body: { providerRef?: string; eventType?: string; amountMinor?: number; ts?: number; sig?: string; reason?: string; paymentId?: string;
          /** PSP processing charge reported by the provider with the payment
           *  event (optional — most providers report fees at settlement; the
           *  T8 true-up records them then). Integer minor units, group-level. */
          pspFeeMinor?: number };
  rawBody: string;
  headerSignature?: string | null;
  /** Phase 1 (E3): INTERNAL-ONLY recovery mode. Set exclusively by the
   *  authorized admin payout-ops sweep when re-feeding an event whose
   *  ORIGINAL delivery was signature-verified and persisted
   *  (PaymentWebhookLog.signatureValid = true). The HMAC is STILL fully
   *  verified against the stored payload — recovery NEVER forges or skips
   *  signature verification — only the ±10-minute freshness window is
   *  waived, because the event's age is precisely WHY it needs recovery.
   *  External webhook routes never set this flag.
   *  PR-C1: `req` carries the ORIGINAL HTTP request when available — used
   *  exclusively for provider-native signature verification (Stage A). */
  req?: Request;
  opts?: { recovery?: boolean };
}): Promise<ProcessResult> {
  // (2b.2) Provider sandbox enforcement FIRST — fail closed. resolvePspProvider
  // falls back to the mock provider for unknown ids, so in production an
  // unregistered provider id can never sneak through: mock is sandboxOnly → 403.
  // AUDIT-2026-12-04 (mock-payment "Not found" fix): the gate now honours the
  // operator opt-in Setting psp.mock.enabled (mockPspAllowed) — the SAME
  // pattern the refund-reconcile cron already uses. Fail-closed default is
  // unchanged (missing/malformed row → deny), but a demo/preview deployment
  // running NODE_ENV=production that explicitly writes the row gets working
  // mock rails end-to-end. Previously the simulate routes' own 404 gate
  // honoured the setting while THIS gate did not — the opt-in row alone
  // turned 404 into 403 PROVIDER_SANDBOX_ONLY and the demo could still not pay.
  // PR-C1: PaymentGroup.provider stores the CHECKOUT METHOD id (e.g.
  // "fpx_curlec"); adapters are keyed by PSP id ("curlec"). pspForMethod
  // maps method ids; PSP-id inputs pass through unchanged.
  const pspId = pspForMethod(input.provider) ?? input.provider;
  const psp = resolvePspProvider(pspId);
  if (psp.sandboxOnly && process.env.NODE_ENV === "production" && !(await mockPspAllowed())) {
    // PR-C1 (payment-routing hardening Phase 3): a REAL production adapter may
    // supersede the mock fallback before this gate rejects — resolve the lazy
    // adapter and re-check its configuration (env OR staged vault) so a
    // configured Curlec rail is never mis-classified as sandbox-only.
    const asyncPsp = await resolvePspProviderAsync(pspId);
    const reallyConfigured =
      asyncPsp.id === pspId &&
      ((await asyncPsp.isConfiguredAsync?.()) ?? asyncPsp.isConfigured?.() ?? false);
    if (!reallyConfigured) {
      throw new ApiError(403, "PROVIDER_SANDBOX_ONLY", `Provider "${input.provider}" is sandbox-only and cannot process webhooks in production`);
    }
  }

  // ---------------------------------------------------------------------------
  // PR-C1 — PROVIDER-NATIVE TWO-STAGE WEBHOOK VERIFICATION (Curlec / stripe_my)
  // ---------------------------------------------------------------------------
  // Stage A — the adapter authenticates the delivery with the provider's
  // OFFICIAL signature scheme (Curlec: x-razorpay-signature = HMAC-SHA256 hex
  // over the RAW body, constant-time compare; body parsed only after the
  // compare succeeds) and normalises the event into the internal vocabulary.
  // Stage B — for payment events the processor then independently fetches the
  // payment + order server-to-server (fetchPaymentEvidence/fetchOrderEvidence)
  // and uses ONLY that authoritative data: captured status, amount, currency,
  // and the provider-order → group-ref binding (receipt). A correctly-signed
  // event whose provider-side reality does not match fails CLOSED (409/502).
  // When the provider adapter is unconfigured (no env, no vault, no test mode)
  // the event falls back to the platform-HMAC mock rails — EXACTLY the
  // pre-existing behaviour for un-adapted providers, so no sandbox flow breaks.
  // No DB transaction is open during any provider network call (the fetches
  // here run before the Serializable claim transaction below).
  // ---------------------------------------------------------------------------
  let nativeAuth: {
    providerRef: string; // provider order id (payment events) / payout entity id
    eventType: string;
    amountMinor: number;
    currency?: string;
    ts: number;
    paymentId?: string;
  } | null = null;
  const nativeAdapter =
    input.req && hasProductionAdapter(pspId)
      ? await resolvePspProviderAsync(pspId)
      : null;
  if (nativeAdapter?.verifyWebhookSignature && input.req) {
    const verdict = await nativeAdapter.verifyWebhookSignature(input.req, input.rawBody);
    if (verdict.valid) {
      // Unmapped provider events (payment.authorized, refund.processed, …)
      // are authenticated but carry no money-state instruction: log + ack.
      if (!verdict.eventType || !verdict.providerRef) {
        await db.paymentWebhookLog.create({
          data: {
            provider: input.provider,
            providerRef: verdict.providerRef ?? "",
            eventType: `unmapped:${String(verdict.eventType ?? "")}`,
            payloadJson: input.rawBody,
            signatureValid: true,
            processed: true,
          },
        });
        return {
          ok: true,
          duplicate: true,
          eventType: verdict.eventType ?? "unmapped",
          orderNumber: "",
          orderStatus: "",
          intentStatus: "",
        };
      }
      const isPayoutEvent = verdict.eventType === "payout.succeeded" || verdict.eventType === "payout.failed";
      if (!isPayoutEvent) {
        // payment.* events — Stage B: order evidence maps the provider order id
        // onto the INTERNAL group ref (receipt); payment evidence (capture
        // events) is the authoritative status/amount/currency.
        let orderReceipt: string | null = null;
        let evidenceAmount: number | undefined;
        let evidenceCurrency: string | undefined;
        let paymentStatus: string | undefined;
        try {
          const orderEvidence = await nativeAdapter.fetchOrderEvidence!(verdict.providerRef);
          orderReceipt = orderEvidence.receipt ?? null;
          evidenceAmount = orderEvidence.amountMinor;
          evidenceCurrency = orderEvidence.currency;
          if (verdict.eventType === "payment.succeeded") {
            const paymentEvidence = await nativeAdapter.fetchPaymentEvidence!(verdict.paymentId ?? "");
            if (paymentEvidence.providerOrderId !== verdict.providerRef) {
              throw new ApiError(409, "PSP_ORDER_MISMATCH", "Provider payment does not belong to the referenced provider order");
            }
            paymentStatus = paymentEvidence.status;
            evidenceAmount = paymentEvidence.amountMinor;
            evidenceCurrency = paymentEvidence.currency;
          }
        } catch (err) {
          if (err instanceof ApiError) throw err;
          // FAIL CLOSED: a high-risk financial mutation may not proceed on
          // unavailable provider evidence (spec §2.2) — log first, then reject.
          await db.paymentWebhookLog.create({
            data: {
              provider: input.provider,
              providerRef: verdict.providerRef,
              eventType: verdict.eventType,
              payloadJson: input.rawBody,
              signatureValid: true,
              processed: false,
            },
          });
          throw new ApiError(
            502,
            "PSP_EVIDENCE_UNAVAILABLE",
            `Provider source-of-truth verification failed for ${verdict.providerRef}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
        if (verdict.eventType === "payment.succeeded" && paymentStatus !== "captured") {
          throw new ApiError(409, "PSP_NOT_CAPTURED", `Provider payment status is "${paymentStatus ?? "unknown"}" — not captured; refusing allocation`);
        }
        nativeAuth = {
          providerRef: orderReceipt ?? verdict.providerRef, // internal group ref when resolvable
          eventType: verdict.eventType,
          amountMinor: evidenceAmount ?? verdict.amountMinor ?? 0,
          currency: evidenceCurrency ?? verdict.currency,
          ts: verdict.ts ?? Date.now(),
          paymentId: verdict.paymentId,
        };
      } else {
        // payout.* events — providerRef is the provider payout id; the payout
        // processor below resolves the payout by its own reference columns.
        nativeAuth = {
          providerRef: verdict.providerRef,
          eventType: verdict.eventType,
          amountMinor: verdict.amountMinor ?? 0,
          currency: verdict.currency,
          ts: verdict.ts ?? Date.now(),
          paymentId: verdict.paymentId,
        };
      }
    } else if (verdict.reason !== "PSP_NOT_CONFIGURED") {
      // Genuinely invalid provider-native signature → discard (log-first).
      await db.paymentWebhookLog.create({
        data: {
          provider: input.provider,
          providerRef: verdict.providerRef ?? String(input.body.providerRef ?? ""),
          eventType: String(input.body.eventType ?? ""),
          payloadJson: input.rawBody,
          signatureValid: false,
          processed: false,
        },
      });
      throw new ApiError(400, "BAD_SIGNATURE", "Provider webhook signature verification failed");
    }
    // reason === PSP_NOT_CONFIGURED → unconfigured real provider rides the
    // platform mock rails (pre-existing behaviour; the checkout availability
    // gate governs buyer-side exposure).
  }

  const providerRef = nativeAuth?.providerRef ?? String(input.body.providerRef ?? "");
  const eventType = nativeAuth?.eventType ?? String(input.body.eventType ?? "");
  const amountMinor = nativeAuth?.amountMinor ?? Math.round(Number(input.body.amountMinor ?? 0));
  const ts = Math.round(nativeAuth?.ts ?? Number(input.body.ts ?? 0));
  const nativePaymentId = nativeAuth?.paymentId ?? null;
  if (!providerRef || !eventType) {
    throw new ApiError(400, "BAD_REQUEST", "providerRef and eventType are required");
  }

  // (2b.1) Timing-safe compare + freshness. signatureValid in the log means
  // "authenticated as a LIVE event": correct MAC AND inside the replay window —
  // a stale-but-correctly-signed delivery is recorded as signatureValid=false
  // (replay protection is part of webhook authentication semantics) and
  // rejected with STALE_EVENT below, AFTER the row is logged.
  // Phase 1 (E3): in recovery mode the row records the HMAC result; the
  // freshness of the ORIGINAL receipt is what authorizes reprocessing.
  const providedSig = input.headerSignature ?? (input.body.sig ? String(input.body.sig) : null);
  // F-04b: the expected MAC binds the optional protected fields from the
  // parsed body (paymentId / pspFeeMinor / reason) — see expectedSignature.
  const expected = expectedSignature(providerRef, eventType, amountMinor, ts, {
    paymentId: input.body.paymentId ?? null,
    pspFeeMinor: input.body.pspFeeMinor ?? null,
    reason: input.body.reason ?? null,
  });
  // PR-C1: a provider-natively authenticated event (Stage A passed, Stage B
  // resolved authoritative fields) does not ALSO need the platform HMAC — the
  // provider's own signature IS the authentication. The replay window still
  // applies against the authenticated event timestamp.
  const sigMatches = nativeAuth != null || (!!providedSig && safeEqual(providedSig, expected));
  const fresh = Math.abs(Date.now() - ts) <= WEBHOOK_TS_WINDOW_MS;
  const recovery = input.opts?.recovery === true;
  const signatureValid = sigMatches && (fresh || recovery);

  // OPTION A first: the ref may be a multi-seller payment group.
  const group = await db.paymentGroup.findUnique({
    where: { ref: providerRef },
    include: {
      orders: {
        orderBy: { createdAt: "asc" },
        include: { items: true, store: { include: { seller: { include: { wallet: true } } } } },
      },
    },
  });

  const intent = group ? null : await db.paymentIntent.findUnique({ where: { providerRef } });

  // ALWAYS log the webhook first (even for invalid signature / unknown ref) —
  // invalid/stale rows stay in the log with their signatureValid flag.
  const log = await db.paymentWebhookLog.create({
    data: {
      provider: input.provider,
      providerRef,
      eventType,
      payloadJson: input.rawBody,
      signatureValid,
      processed: false,
      orderId: group?.orders[0]?.id ?? intent?.orderId ?? null,
    },
  });

  if (!sigMatches) {
    throw new ApiError(400, "BAD_SIGNATURE", "Webhook signature verification failed");
  }
  if (!fresh && !recovery) {
    throw new ApiError(400, "STALE_EVENT", `Webhook timestamp is outside the ±${WEBHOOK_TS_WINDOW_MS / 60_000}-minute acceptance window (replay protection)`);
  }

  // ------------------------------------------------------------------ FIN-2b: inbound payout events
  if (eventType === "payout.succeeded" || eventType === "payout.failed") {
    return processPayoutEvent({ provider: input.provider, providerRef, eventType, amountMinor, reason: nativeAuth ? null : input.body.reason ?? null, logId: log.id });
  }

  // ------------------------------------------------------------------ OPTION A group path
  if (group) {
    // LATE PAYMENT AFTER EXPIRY — defined recovery policy (F3 remediation):
    // the expiry sweep has already claimed this group, transitioned its orders
    // to a terminal unpaid state and RESTOCKED the items. Fulfilling now would
    // sell unreserved stock; accepting the money without goods would steal.
    // The ONLY safe response is a definitive refusal: no money moves, no order
    // is resurrected, the PSP sees a permanent failure (mock PSP surfaces it
    // to the buyer as an expired payment window). Never silently fulfill.
    //
    // DURABLE REFUND OBLIGATION (mission: final operational gaps): a REAL PSP
    // has already CAPTURED the buyer's funds when this verified event arrives —
    // the 409 below protects the order/inventory transition, it does not return
    // those funds. Record the obligation BEFORE refusing so a crash between the
    // two leaves at worst "case exists, webhook answered 5xx" → PSP redelivery
    // converges on the unique (provider, providerRef) row. Re-reservation is
    // deliberately NOT attempted (business rule: released stock may be re-sold;
    // fulfilling a stale payment without buyer re-consent is not legitimate).
    if (eventType === "payment.succeeded" && group.status === "expired") {
      await recordLatePaymentObligation({
        provider: input.provider,
        providerRef,
        providerPaymentId: nativePaymentId ?? input.body.paymentId ?? null,
        amountMinor,
        groupTotalMinor: group.totalMinor,
        currency: group.currency,
      });
      await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
      throw new ApiError(409, "GROUP_EXPIRED", `Payment group ${providerRef} expired before payment completed — no money was moved; the buyer must start a new checkout`);
    }
    if (eventType === "payment.failed") {
      // No money moves on failure — a single conditional update is fine outside
      // a Serializable tx (an already-succeeded group ignores the failed event).
      if (group.status === "succeeded") {
        await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
        return {
          ok: true,
          duplicate: true,
          eventType,
          orderNumber: group.orders[0]?.orderNumber ?? "",
          orderNumbers: group.orders.map((o) => o.orderNumber),
          orderStatus: "paid",
          intentStatus: "succeeded",
          isGroup: true,
        };
      }
      // C1.1 verification fix (Phase 2.2): CONDITIONAL failed-write. The status
      // snapshot above is stale by definition — if the expiry sweep claimed the
      // group `expired` in between, an unconditional update would RE-OPEN it to
      // `failed`, making it sweepable AND webhook-claimable again. Only a group
      // still in requires_payment|failed may be marked failed; an expired group
      // is never resurrected (the late-payment policy below owns that case).
      await db.paymentGroup.updateMany({
        where: { id: group.id, status: { in: ["requires_payment", "failed"] } },
        data: { status: "failed" },
      });
      await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
      return {
        ok: true,
        duplicate: false,
        eventType,
        orderNumber: group.orders[0]?.orderNumber ?? "",
        orderNumbers: group.orders.map((o) => o.orderNumber),
        orderStatus: group.orders[0]?.status ?? "payment_pending",
        intentStatus: "failed",
        isGroup: true,
      };
    }

    // Unknown-event + amount checks BEFORE the claim (unchanged order) — a
    // malformed delivery must never even attempt the status flip.
    if (eventType !== "payment.succeeded") {
      throw new ApiError(400, "UNKNOWN_EVENT", `Unsupported eventType: ${eventType}`);
    }

    if (amountMinor !== group.totalMinor) {
      throw new ApiError(409, "AMOUNT_MISMATCH", `Webhook amount ${amountMinor} does not match payment group ${group.totalMinor}`);
    }

    // PR-C1 (spec §5.2): provider-reported currency must equal the locked
    // group currency (MYR). The provider-side evidence is the authority — a
    // correctly-signed event in the wrong currency fails closed.
    if (nativeAuth?.currency && nativeAuth.currency !== group.currency) {
      throw new ApiError(409, "CURRENCY_MISMATCH", `Provider payment currency ${nativeAuth.currency} does not match payment group ${group.currency}`);
    }

    const settings = await getCommissionSettings();
    const fulfilmentCfg = await loadFulfilmentPolicyConfig();
    // PR-SETTLEMENT (Phase 5): the operating settlement mode at capture time.
    const activeSettlementMode = await resolveSettlementMode();
    const paidAt = new Date();

    // SUCCESS PATH — one Serializable transaction around claim + money.
    // The conditional claim is the FIRST write: count 0 ⇒ another delivery
    // already succeeded ⇒ nothing this tx wrote (the claim was the only
    // intended write) ⇒ return the duplicate sentinel; committing an empty tx
    // is equivalent to rollback-by-return.
    //
    // F1 REMEDIATION (measured): concurrent same-seller confirmations used to
    // mass-abort here (P2034 SSI conflicts on the wallet-cache row — 0/15 in
    // the measured storm). Two fixes, both evidence-driven:
    //   1. the wallet-cache refresh moved OUT of this tx (post-commit,
    //      best-effort) — the wallet row is no longer in this tx's conflict
    //      domain; payout authorization never trusted the cache anyway;
    //   2. bounded P2034 retry of the WHOLE transaction (2 retries, jittered
    //      backoff). SSI conflicts are transient by definition; the claim's
    //      conditional update + ledger dedupKeys make a full retry safe (no
    //      double-posting is possible). PSP calls stay outside — nothing
    //      non-transactional is ever retried.
    const walletIdsTouched = new Set<string>();
    // F1 [Measured]: notification/audit fan-out (notify, dispatchStoreWebhooks,
    // logActivity, shopper nudge) used to run INSIDE the Serializable tx — but
    // on the GLOBAL db client, i.e. on ADDITIONAL pool connections while the tx
    // holds its own. Under concurrent confirmations that multiplies connection
    // demand inside the tx window (15 webhooks × ≥2 connections vs pool of 10)
    // → measured P2024 connection-starvation + P2028 (dev.log). Money + order
    // state stay transactional; the non-transactional side effects fire
    // POST-COMMIT. dedupKeys make a redelivery unable to multiply mail; a
    // crash in the post-commit window can only delay/lose OBSERVABILITY rows,
    // never financial state — the correct trade for a bounded money tx.
    const postedOrders: { order: (typeof group.orders)[number]; sellerEmail: string | null }[] = [];
    let outcome: { claimed: boolean } | undefined;
    // C1.1 (Phase 2.2): set when the Serializable tx ABORTED because a member
    // order had already left `payment_pending` (expiry sweep released it) — the
    // group claim rolled back, the late-payment obligation path takes over.
    let ordersChanged = false;
    for (let attempt = 1; ; attempt++) {
      try {
        outcome = await db.$transaction(
      async (tx) => {
        // Bounded-failure policy (measured): a row lock held by another session
        // stalls statements past Prisma's interactive-tx timer (measured 120 s
        // = the server's 2-min statement_timeout). Session-scoped 10 s bound,
        // self-reverting at commit/rollback — lock contention fails FAST, the
        // PSP redelivers, and no pool connection is burned for 2 minutes.
        await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
        const claim = await tx.paymentGroup.updateMany({
          where: { id: group.id, status: { notIn: ["succeeded", "expired"] } },
          data: { status: "succeeded", paidAt },
        });
        if (claim.count === 0) return { claimed: false as const };

        // C1.1 (Phase 2.2) — per-order state verification INSIDE the claim tx:
        // re-read every member order and require `payment_pending`. A late
        // webhook must NEVER resurrect an order the expiry sweep already
        // cancelled/restocked (double-sell). Mismatch ⇒ THROW so the group
        // claim ROLLS BACK (a released order must not sit in a "succeeded"
        // group) and the caller records the durable refund obligation.
        // (Mirrors the legacy single-intent guard below; the group path
        // previously lacked it.)
        for (const order of group.orders) {
          const fresh = await tx.order.findUnique({ where: { id: order.id }, select: { status: true } });
          if (!fresh || fresh.status !== "payment_pending") {
            throw new OrderStateAbort(
              `Order ${order.orderNumber} is "${fresh?.status ?? "missing"}" — released before payment confirmed`
            );
          }
        }

        for (const order of group.orders) {
          await transitionOrder({
            orderId: order.id,
            toStatus: "paid",
            actor: "system",
            note: `Payment ${providerRef} succeeded via ${group.provider} (group payment)`,
            timestamps: { paidAt },
            tx,
          });

          // FULFILMENT POLICY CLOCKS (2026-12-12): stamp the buyer-protection
          // + acknowledgement clocks at payment (write-once, anchored to
          // paidAt — immune to every seller action; the owner's countdown
          // safeguard). CAS on NULL keeps them immutable-once-written.
          await tx.order.updateMany({
            where: { id: order.id, cancelEligibleAt: null },
            data: {
              cancelEligibleAt: computeCancelEligibleAt(paidAt, fulfilmentCfg),
              acknowledgementDueAt: computeAcknowledgementDueAt(paidAt, fulfilmentCfg),
            },
          });

          // PR-SETTLEMENT (Phase 5): stamp the ACTIVE settlement mode onto the
          // order — frozen with the money at capture time (an order never mixes
          // modes; the maturity worker + T7 evidence handling key off this
          // snapshot). CAS on NULL: write-once, never re-stamped.
          await tx.order.updateMany({
            where: { id: order.id, settlementMode: null },
            data: { settlementMode: activeSettlementMode },
          });

          // Ledger T1 — seller wallet credited with net, hold until = paidAt +
          // holdDays (time-based rules) or the EVENT SENTINEL when
          // holdReleaseRule is courier_collection / days_after_delivered (the
          // collection-release writer is then the only thing that can mature
          // the credit — fulfilment policy §6.3).
          const seller = order.store.seller;
          const wallet = seller?.wallet;
          if (seller && wallet) {
            const holdDays = seller.holdDaysOverride ?? settings.payoutHoldDays;
            const legacyHoldUntil = new Date(paidAt.getTime() + holdDays * 86400000);
            const holdUntil = holdUntilForNewOrder(settings.holdReleaseRule as HoldReleaseRule, legacyHoldUntil);
            const commissionMinor = order.items.reduce((s, i) => s + i.commissionMinor, 0);
            const sellerNetMinor = order.items.reduce((s, i) => s + i.sellerNetMinor, 0);
            // AFFILIATE — seller-funded pool (T1 4th line; 0 ⇒ legacy 3-line
            // posting stays byte-compatible) + the commission rows themselves
            // (exactly once per order item: unique orderItemId idempotency).
            const affiliateMinor = order.items.reduce((s, i) => s + i.affiliatePoolMinor, 0);
            // PSP COST PASS-THROUGH (2026-12-05): when the provider reports the
            // actual processing charge WITH the payment event, allocate the
            // group-level fee across orders by order total and book it at T1
            // (seller-borne, PLATFORM:PSP_PASS_THROUGH — never platform revenue).
            const pspFeeReported = Math.max(0, Math.round(Number(input.body.pspFeeMinor ?? 0))) || 0;
            const groupTotalAll = group.orders.reduce((s, o) => s + o.totalMinor, 0);
            const orderPspFee =
              pspFeeReported > 0 && groupTotalAll > 0
                ? divHalfUp(pspFeeReported * order.totalMinor, groupTotalAll)
                : 0;
            if (wallet) walletIdsTouched.add(wallet.id);
            // THREE-WAY ALLOCATION (2026-12-14): the frozen snapshot's buyer-
            // funded shipping splits out of the seller credit into the
            // order-specific SHIPPING_RESERVE (T1 credit + state row). Zero
            // shipping ⇒ no reserve line, no row — legacy shape preserved.
            const buyerShippingMinor = Math.max(0, order.shippingMinor);
            await postOrderPaid({
              orderId: order.id,
              orderNumber: order.orderNumber,
              walletId: wallet.id,
              provider: group.provider,
              totalMinor: order.totalMinor,
              sellerNetMinor,
              commissionMinor,
              buyerShippingMinor,
              affiliateMinor,
              pspFeeMinor: orderPspFee,
              holdUntil,
              currency: order.currency,
              occurredAt: paidAt,
              tx,
              refreshCache: false, // post-commit below — keeps the wallet row out of this tx's conflict domain
            });
            await ensureShippingReserve(tx, {
              orderId: order.id,
              orderNumber: order.orderNumber,
              walletId: wallet.id,
              buyerShippingMinor,
              paymentGroupRef: group.id,
              provider: group.provider,
            });
            await postAffiliateCommissionsForOrder(tx, order, paidAt);
          }
          postedOrders.push({ order, sellerEmail: seller?.email ?? null });
        }

        // Server-side cart clearing — only the PURCHASED variants leave the cart,
        // and only on verified payment success (never on failure/pending). Lines
        // the buyer unchecked (kept for later) survive: selection-aware carts.
        // Guest checkouts (Phase 2.2): PaymentGroup.shopperId is nullable —
        // clear by the orders' cartToken instead (the legacy single-intent
        // path's precedent). Inside the tx: a rollback never strands paid
        // items out of the cart inconsistently.
        const purchasedVariantIds = [
          ...new Set(group.orders.flatMap((o) => o.items.map((it) => it.variantId)).filter((v): v is string => Boolean(v))),
        ];
        if (group.shopperId) {
          await tx.cartItem.deleteMany({
            where: { cart: { shopperId: group.shopperId }, variantId: { in: purchasedVariantIds } },
          });
        } else {
          const guestCartTokens = [
            ...new Set(group.orders.map((o) => o.cartToken).filter((t): t is string => Boolean(t))),
          ];
          if (guestCartTokens.length > 0) {
            await tx.cartItem.deleteMany({
              where: { cart: { token: { in: guestCartTokens } }, variantId: { in: purchasedVariantIds } },
            });
          }
        }

        return { claimed: true as const };
      },
      // timeout: measured evidence (dev.log) — ~18-query Serializable tx over
      // remote RTT exceeds Prisma's 5 s default under concurrency (P2028 ×13).
      // 15 s is a BOUNDED policy, not the unbounded external-lock stall.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }
        );
        break;
      } catch (e) {
        // C1.1: order-state abort is deterministic (not transient) — never
        // retried; the group claim has already rolled back.
        if (e instanceof OrderStateAbort) { ordersChanged = true; break; }
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2034" && attempt < 3) {
          await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
          continue;
        }
        // Phase 1 (E3): P2034 exhaustion → explicit 503 PAYMENT_TX_RETRY_EXHAUSTED
        // (the provider retries later; the row stays processed=false for the
        // ops sweep) instead of a raw 500 with no recovery contract.
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2034") {
          throw new ApiError(503, "PAYMENT_TX_RETRY_EXHAUSTED", "The payment could not be confirmed due to sustained concurrent activity — the provider should retry this delivery", { attempts: attempt });
        }
        throw e;
      }
    }

    // C1.1 — a member order was already released by the expiry sweep: the
    // payment is late for goods whose stock was returned. Same policy as
    // GROUP_EXPIRED: record the durable refund obligation (the PSP has the
    // buyer's funds — they must be returned), mark the delivery processed,
    // and refuse. Never resurrect, never fulfill.
    if (ordersChanged) {
      await recordLatePaymentObligation({
        provider: input.provider,
        providerRef,
        providerPaymentId: nativePaymentId ?? input.body.paymentId ?? null,
        amountMinor,
        groupTotalMinor: group.totalMinor,
        currency: group.currency,
      });
      await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
      throw new ApiError(409, "ORDER_EXPIRED", `Order(s) for payment ${providerRef} were already expired or cancelled before payment completed — no money was moved; the buyer will be refunded via reconciliation`);
    }

    if (!outcome?.claimed) {
      // Claim lost — WHY decides the answer. A concurrent delivery that
      // succeeded → genuine duplicate (ok). But a group the expiry sweep
      // claimed between our load and our claim must NOT be answered "ok":
      // the money must not be captured for goods we already restocked.
      // (Late-payment recovery policy — see the expired check above.)
      const nowStatus = (await db.paymentGroup.findUnique({ where: { id: group.id }, select: { status: true } }))?.status;
      if (nowStatus === "expired") {
        // The sweep won the claim while this delivery was in flight — same
        // late-payment policy as above, including the durable refund obligation.
        // G5 ordering fix: the obligation is recorded BEFORE the delivery is
        // marked processed, so a failed upsert still leaves the row unprocessed
        // for the ops recovery sweep (matches the pre-claim path's order).
        await recordLatePaymentObligation({
          provider: input.provider,
          providerRef,
          providerPaymentId: nativePaymentId ?? input.body.paymentId ?? null,
          amountMinor,
          groupTotalMinor: group.totalMinor,
          currency: group.currency,
        });
        await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
        throw new ApiError(409, "GROUP_EXPIRED", `Payment group ${providerRef} expired before payment completed — no money was moved; the buyer must start a new checkout`);
      }
      await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
      return {
        ok: true,
        duplicate: true,
        eventType,
        orderNumber: group.orders[0]?.orderNumber ?? "",
        orderNumbers: group.orders.map((o) => o.orderNumber),
        orderStatus: "paid",
        intentStatus: "succeeded",
        isGroup: true,
      };
    }

    await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });

    // POST-COMMIT fan-out (see F1 note above) — non-transactional side effects.
    // FININT event tripwire (§6): T1 committed per captured order — the
    // debounce coalesces a multi-order payment group into ONE targeted scan.
    for (const { order, sellerEmail } of postedOrders) {
      finintPostCommitHook({ kind: "payment_captured", orderId: order.id });
      try {
        await dispatchStoreWebhooks({
          storeId: order.storeId,
          event: "order.paid",
          payload: { orderNumber: order.orderNumber, totalMinor: order.totalMinor, currency: order.currency, paymentGroupRef: providerRef },
        });
        if (sellerEmail) {
          await notify({ event: "order.paid", channel: "email", recipient: sellerEmail, subject: `You have a new paid order ${order.orderNumber}`, dedupKey: `order.paid.email:${order.id}` });
          await notify({ event: "order.paid", channel: "inapp", recipient: sellerEmail, subject: "You have a new paid order", dedupKey: `order.paid.inapp:${order.id}` });
        }
        await notify({ event: "order.receipt", channel: "email", recipient: order.customerEmail, subject: `Your order ${order.orderNumber} is confirmed`, dedupKey: `order.receipt.email:${order.id}` });
        await notifyShopperOrderConfirmed({ orderNumber: order.orderNumber, shopperId: order.shopperId, storeId: order.storeId, store: order.store });
        await logActivity({ actorType: "system", action: "payment.succeeded", entityType: "order", entityId: order.id, meta: { providerRef, provider: group.provider, totalMinor: order.totalMinor, paymentGroup: true } });
        // AUTOMATED BASELINE FRAUD PROTECTION (2026-12-11 audit §2.4) —
        // record-only risk indicators on every confirmed payment. Runs in the
        // post-commit fan-out (never inside the money tx) and swallows its own
        // errors: a broken indicator can never break a payment confirmation.
        await evaluateOrderRisk({
          id: order.id,
          orderNumber: order.orderNumber,
          customerEmail: order.customerEmail,
          shopperId: order.shopperId,
          totalMinor: order.totalMinor,
        });
        // AD-RETARGETING — canonical order_completed (workplan D2 six-event
        // contract). Fire-and-forget; dispatch never throws. Stable event_id
        // (`oc:<orderId>`) makes webhook redeliveries converge platform-side.
        void dispatchCanonicalEvent({
          eventId: `oc:${order.id}`,
          name: "order_completed",
          occurredAt: new Date().toISOString(),
          storeId: order.storeId,
          storeSlug: order.store?.slug,
          productId: order.items[0]?.productId ?? undefined,
          productName: order.items[0]?.title,
          variantId: order.items[0]?.variantId ?? undefined,
          valueMinor: order.totalMinor,
          qty: order.items.reduce((sum, it) => sum + it.qty, 0),
          currency: "MYR",
          email: order.customerEmail,
          orderNumber: order.orderNumber,
          source: "server",
          scope: "vendor",
        });
      } catch (e) {
        // Observability/notification loss never fails the money path.
        console.error(`[post-commit] fan-out failed for order ${order.orderNumber} (non-financial, dedupKey-guarded):`, e instanceof Error ? e.message : e);
      }
    }

    // F1 — post-commit wallet-cache refresh (best-effort, OUTSIDE the money
    // tx). A failure here leaves the display cache stale — classified as
    // benign time-maturity/event staleness by the ledger invariant, invisible
    // to payout authorization (which recomputes truth transactionally), and
    // self-healing on the next wallet event or wallet-page read.
    for (const wid of walletIdsTouched) {
      try {
        await refreshWalletCache(wid);
      } catch (e) {
        console.error(`[wallet-cache] post-commit refresh failed for ${wid} (benign, self-heals):`, e instanceof Error ? e.message : e);
      }
    }

    // (FIN-1 1.6 wiring) T2 auto-settle — AFTER the success tx commits. The
    // recipe is idempotent (dedupKey gateway_settlement:settlement:{ref}), so a
    // crash here is healed by the next delivery's claim-miss path... which is
    // why the call lives outside the tx: the PSP settles buyer funds to the
    // platform bank account; T2 clears the GATEWAY:{provider} receivable into
    // BANK_MAIN. Default setting false = dormant (documented decision).
    if (await autoSettleEnabled()) {
      await postGatewaySettlement({ provider: group.provider, amountMinor: group.totalMinor, ref: providerRef, occurredAt: paidAt });
    }

    return {
      ok: true,
      duplicate: false,
      eventType,
      orderNumber: group.orders[0]?.orderNumber ?? "",
      orderNumbers: group.orders.map((o) => o.orderNumber),
      orderStatus: "paid",
      intentStatus: "succeeded",
      isGroup: true,
    };
  }

  // ------------------------------------------------------------------ legacy single-order path
  if (!intent) {
    throw new ApiError(404, "INTENT_NOT_FOUND", "Payment intent not found");
  }

  if (eventType === "payment.failed") {
    if (intent.status === "succeeded") {
      await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
      const order = await db.order.findUnique({ where: { id: intent.orderId } });
      return {
        ok: true,
        duplicate: true,
        eventType,
        orderNumber: order?.orderNumber ?? "",
        orderStatus: order?.status ?? "",
        intentStatus: intent.status,
      };
    }
    // C1.1 verification fix (Phase 2.2): CONDITIONAL failed-write — the stale
    // read at the top of this branch must not be trusted. If a racing success
    // tx committed after our snapshot, an unconditional update would flip a
    // SUCCEEDED intent (money captured, order paid) to failed. Same guard as
    // the success path's claim: only requires_payment|failed may become failed.
    // (V-F1: the whitelist now lives in payment-claim-states.ts — one source.)
    await db.paymentIntent.updateMany({
      where: { id: intent.id, status: { in: [...INTENT_SUCCESS_CLAIMABLE_STATUSES] } },
      data: { status: "failed" },
    });
    const order = await db.order.findUnique({ where: { id: intent.orderId } });
    await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
    return {
      ok: true,
      duplicate: false,
      eventType,
      orderNumber: order?.orderNumber ?? "",
      orderStatus: order?.status ?? "",
      intentStatus: "failed",
    };
  }

  if (eventType !== "payment.succeeded") {
    throw new ApiError(400, "UNKNOWN_EVENT", `Unsupported eventType: ${eventType}`);
  }

  if (amountMinor !== intent.amountMinor) {
    throw new ApiError(409, "AMOUNT_MISMATCH", `Webhook amount ${amountMinor} does not match intent ${intent.amountMinor}`);
  }

  // Phase 1 (E1) — late-payment guard for LEGACY single-intent orders, mirroring
  // the group path's GROUP_EXPIRED policy: if the order already left
  // payment_pending because the expiry sweep released its stock (cancelled /
  // payment_expired — the sweep now covers legacy intents), the payment can no
  // longer be fulfilled. Refuse, record the durable refund obligation, and let
  // the PSP refund per its own cadence. transitionOrder is unconditional, so
  // WITHOUT this guard a late webhook would resurrect a released order
  // (double-sell). Money never moves on refusal.
  const guardOrder = await db.order.findUnique({
    where: { id: intent.orderId },
    select: { id: true, status: true, currency: true },
  });
  if (guardOrder && (guardOrder.status === "payment_expired" || guardOrder.status === "cancelled")) {
    await recordLatePaymentObligation({
      provider: input.provider,
      providerRef,
      providerPaymentId: input.body.paymentId ?? null,
      amountMinor,
      groupTotalMinor: intent.amountMinor,
      currency: guardOrder.currency,
    });
    await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
    throw new ApiError(409, "ORDER_EXPIRED", `Order for payment ${providerRef} expired before payment completed — no money was moved; the buyer must start a new checkout`);
  }

  const settings = await getCommissionSettings();
  const fulfilmentCfg = await loadFulfilmentPolicyConfig();
  const paidAt = new Date();

  // SUCCESS PATH — same claim-first Serializable pattern as the group path,
  // with the same F1 remediation (post-commit wallet refresh + bounded P2034
  // retry of the whole transaction).
  const walletIdsTouched = new Set<string>();
  // C1.1 verification fix: set when the legacy success tx aborted because the
  // order was already released (same semantics as the group path's
  // ordersChanged) — converted into the late-payment obligation below.
  let legacyOrdersChanged = false;
  // NOTE: array holder (same pattern as the group path's postedOrders) — a
  // `let x: T | null = null` assigned inside the $transaction callback gets
  // CFA-narrowed to `null` at post-commit use sites (TS never sees the callback
  // assignment), making `if (postedOrder)` `never` and every property access an
  // error. Array contents are not flow-narrowed, so the post-commit fan-out
  // below reads the real types.
  const postedOrderRef: { order: Prisma.OrderGetPayload<{ include: { items: true; store: { include: { seller: { include: { wallet: true } } } } } }>; sellerEmail: string | null }[] = [];
  let outcome: { claimed: boolean } | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      outcome = await db.$transaction(
    async (tx) => {
      // Bounded-failure policy (see group path) — 10 s per-statement bound.
      await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
      const claim = await tx.paymentIntent.updateMany({
        // V-F1 (stage-gate verification): STRICT claimable whitelist instead
        // of `not: "succeeded"`. A fully-refunded intent ("refunded", set by
        // admin refund processing on full refunds) must NEVER be re-claimed
        // into "succeeded" — a recovery re-feed (admin payouts sweep,
        // recovery:true) or re-simulate would otherwise resurrect the ORDER
        // refunded → paid (status-history corruption + false success
        // envelope). Mirrors the group path's member-order whitelist
        // (all `payment_pending`); see lib/payment-claim-states.ts.
        where: { id: intent.id, status: { in: [...INTENT_SUCCESS_CLAIMABLE_STATUSES] } },
        data: { status: "succeeded" },
      });
      if (claim.count === 0) return { claimed: false as const };

      const order = await tx.order.findUnique({
        where: { id: intent.orderId },
        include: { items: true, store: { include: { seller: { include: { wallet: true } } } } },
      });
      if (!order) throw new ApiError(404, "ORDER_NOT_FOUND", "Order for payment intent not found");

      // C1.1 verification fix (Phase 2.2): per-order state verification INSIDE
      // the claim tx — mirrors the group path exactly (the pre-tx guard above
      // is stale by construction: transitionOrder is unconditional, so a
      // release committed between that read and this tx would otherwise be
      // resurrected here, re-selling stock the sweep already returned).
      // Deterministic abort → the intent claim ROLLS BACK → the late-payment
      // obligation + 409 ORDER_EXPIRED below (never retried).
      if (order.status === "payment_expired" || order.status === "cancelled") {
        throw new OrderStateAbort(
          `legacy order ${order.id} is ${order.status} — refusing payment ${providerRef} (late-payment policy)`
        );
      }

      await transitionOrder({ orderId: order.id, toStatus: "paid", actor: "system", note: `Payment ${providerRef} succeeded via ${intent.provider}`, timestamps: { paidAt }, tx });

      // FULFILMENT POLICY CLOCKS — same as the group path (write-once at
      // payment; anchored to paidAt, immune to every seller action).
      await tx.order.updateMany({
        where: { id: order.id, cancelEligibleAt: null },
        data: {
          cancelEligibleAt: computeCancelEligibleAt(paidAt, fulfilmentCfg),
          acknowledgementDueAt: computeAcknowledgementDueAt(paidAt, fulfilmentCfg),
        },
      });

      // Server-side cart clearing — only the PURCHASED variants leave the cart,
      // and only on verified payment success (never on failure/pending, never
      // client-driven). Account carts clear by shopperId; the token is a legacy/
      // reconciliation fallback for rows that predate account-scoped carts.
      // Selection-aware: unchecked (kept-for-later) lines are never removed here.
      const purchasedVariantIds = [...new Set(order.items.map((it) => it.variantId).filter((v): v is string => Boolean(v)))];
      if (order.shopperId) {
        await tx.cartItem.deleteMany({
          where: { cart: { shopperId: order.shopperId }, variantId: { in: purchasedVariantIds } },
        });
      } else if (order.cartToken) {
        await tx.cartItem.deleteMany({
          where: { cart: { token: order.cartToken }, variantId: { in: purchasedVariantIds } },
        });
      }

      // Ledger T1 — seller wallet credited with net, hold until = paidAt +
      // holdDays (time-based rules) or the EVENT SENTINEL for event-based
      // release rules (see the group-path note — fulfilment policy §6.3).
      const seller = order.store.seller;
      const wallet = seller?.wallet;
      if (seller && wallet) {
        const holdDays = seller.holdDaysOverride ?? settings.payoutHoldDays;
        const legacyHoldUntil = new Date(paidAt.getTime() + holdDays * 86400000);
        const holdUntil = holdUntilForNewOrder(settings.holdReleaseRule as HoldReleaseRule, legacyHoldUntil);
        const commissionMinor = order.items.reduce((s, i) => s + i.commissionMinor, 0);
        const sellerNetMinor = order.items.reduce((s, i) => s + i.sellerNetMinor, 0);
        // AFFILIATE — pool + commission rows (see group-path note).
        const affiliateMinor = order.items.reduce((s, i) => s + i.affiliatePoolMinor, 0);
        walletIdsTouched.add(wallet.id);
        // THREE-WAY ALLOCATION (2026-12-14) — see the group-path note.
        const buyerShippingMinor = Math.max(0, order.shippingMinor);
        await postOrderPaid({
          orderId: order.id,
          orderNumber: order.orderNumber,
          walletId: wallet.id,
          provider: intent.provider,
          totalMinor: intent.amountMinor,
          sellerNetMinor,
          commissionMinor,
          buyerShippingMinor,
          affiliateMinor,
          holdUntil,
          currency: order.currency,
          occurredAt: paidAt,
          tx,
          refreshCache: false, // post-commit below (F1)
        });
        await ensureShippingReserve(tx, {
          orderId: order.id,
          orderNumber: order.orderNumber,
          walletId: wallet.id,
          buyerShippingMinor,
          paymentGroupRef: order.paymentGroupId,
          provider: intent.provider,
        });
        await postAffiliateCommissionsForOrder(tx, order, paidAt);
      }

      // Notification/audit fan-out moved POST-COMMIT (group-path F1 note):
      // these ran on the global db client inside the tx window, multiplying
      // pool-connection demand under concurrency (measured P2024/P2028).
      postedOrderRef.push({ order, sellerEmail: seller?.email ?? null });

      return { claimed: true as const };
    },
    // timeout: same measured P2028 evidence as the group path.
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 }
      );
      break;
    } catch (e) {
      // C1.1 verification fix: order-state abort is deterministic — never
      // retried; the intent claim has already rolled back (same as group path).
      if (e instanceof OrderStateAbort) { legacyOrdersChanged = true; break; }
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2034" && attempt < 3) {
        await new Promise((r) => setTimeout(r, 50 + Math.random() * 100));
        continue;
      }
      throw e;
    }
  }

  // C1.1 verification fix — legacy twin of the group path's ordersChanged
  // handler: the order was already released by the sweep (or cancelled), so
  // the payment is late for returned stock. Record the durable refund
  // obligation FIRST (G5 ordering fix: never mark the delivery processed
  // before the obligation exists — an ops sweep must still be able to re-feed
  // this row), then refuse with 409. Never resurrect, never fulfill.
  if (legacyOrdersChanged) {
    await recordLatePaymentObligation({
      provider: input.provider,
      providerRef,
      providerPaymentId: input.body.paymentId ?? null,
      amountMinor,
      groupTotalMinor: intent.amountMinor,
      currency: guardOrder?.currency ?? "MYR",
    });
    await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
    throw new ApiError(409, "ORDER_EXPIRED", `Order for payment ${providerRef} was already expired or cancelled before payment completed — no money was moved; the buyer will be refunded via reconciliation`);
  }

  if (!outcome?.claimed) {
    // V-F1 (stage-gate verification): the claim can miss for two reasons —
    // (a) a genuine duplicate of an already-succeeded payment (idempotent
    // re-delivery), or (b) the intent is in a TERMINAL state the claim
    // whitelist excludes (e.g. "refunded": money already returned — a
    // recovery re-feed must NOT resurrect it). Report the ACTUAL intent
    // status instead of hardcoding "succeeded" so ops envelopes never
    // mislabel a refunded intent as paid. Either way: no money moves, the
    // delivery is acked (processed) so the PSP stops retrying, and the
    // idempotency/reconciliation behaviour is unchanged.
    const [missOrder, freshIntent] = await Promise.all([
      db.order.findUnique({ where: { id: intent.orderId } }),
      db.paymentIntent.findUnique({ where: { id: intent.id }, select: { status: true } }),
    ]);
    await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });
    return {
      ok: true,
      duplicate: true,
      eventType,
      orderNumber: missOrder?.orderNumber ?? "",
      orderStatus: missOrder?.status ?? "",
      intentStatus: freshIntent?.status ?? "succeeded",
    };
  }

  await db.paymentWebhookLog.update({ where: { id: log.id }, data: { processed: true } });

  // POST-COMMIT fan-out (see group-path F1 note) — non-transactional side effects.
  // FININT event tripwire (§6): T1 committed — same tripwire as the group path.
  for (const { order, sellerEmail } of postedOrderRef) {
    finintPostCommitHook({ kind: "payment_captured", orderId: order.id });
    try {
      await dispatchStoreWebhooks({
        storeId: order.storeId,
        event: "order.paid",
        payload: { orderNumber: order.orderNumber, totalMinor: order.totalMinor, currency: order.currency },
      });
      if (sellerEmail) {
        await notify({ event: "order.paid", channel: "email", recipient: sellerEmail, subject: `You have a new paid order ${order.orderNumber}`, dedupKey: `order.paid.email:${order.id}` });
        await notify({ event: "order.paid", channel: "inapp", recipient: sellerEmail, subject: "You have a new paid order", dedupKey: `order.paid.inapp:${order.id}` });
      }
      await notify({ event: "order.receipt", channel: "email", recipient: order.customerEmail, subject: `Your order ${order.orderNumber} is confirmed`, dedupKey: `order.receipt.email:${order.id}` });
      await notifyShopperOrderConfirmed({ orderNumber: order.orderNumber, shopperId: order.shopperId, storeId: order.storeId, store: order.store });
      await logActivity({ actorType: "system", action: "payment.succeeded", entityType: "order", entityId: order.id, meta: { providerRef, provider: intent.provider, totalMinor: intent.amountMinor } });
      // AUTOMATED BASELINE FRAUD PROTECTION — same contract as the group path
      // (record-only, post-commit, never throws).
      await evaluateOrderRisk({
        id: order.id,
        orderNumber: order.orderNumber,
        customerEmail: order.customerEmail,
        shopperId: order.shopperId,
        totalMinor: order.totalMinor,
      });
      // AD-RETARGETING — canonical order_completed (legacy single-order path;
      // same contract as the group path above).
      void dispatchCanonicalEvent({
        eventId: `oc:${order.id}`,
        name: "order_completed",
        occurredAt: new Date().toISOString(),
        storeId: order.storeId,
        storeSlug: order.store?.slug,
        productId: order.items[0]?.productId ?? undefined,
        productName: order.items[0]?.title,
        variantId: order.items[0]?.variantId ?? undefined,
        valueMinor: order.totalMinor,
        qty: order.items.reduce((sum, it) => sum + it.qty, 0),
        currency: "MYR",
        email: order.customerEmail,
        orderNumber: order.orderNumber,
        source: "server",
        scope: "vendor",
      });
    } catch (e) {
      console.error(`[post-commit] fan-out failed for order ${order.orderNumber} (non-financial, dedupKey-guarded):`, e instanceof Error ? e.message : e);
    }
  }

  // F1 — post-commit wallet-cache refresh (same rationale as the group path).
  for (const wid of walletIdsTouched) {
    try {
      await refreshWalletCache(wid);
    } catch (e) {
      console.error(`[wallet-cache] post-commit refresh failed for ${wid} (benign, self-heals):`, e instanceof Error ? e.message : e);
    }
  }

  // T2 auto-settle (see group path) — after commit, idempotent recipe.
  if (await autoSettleEnabled()) {
    await postGatewaySettlement({ provider: intent.provider, amountMinor: intent.amountMinor, ref: providerRef, occurredAt: paidAt });
  }

  return {
    ok: true,
    duplicate: false,
    eventType,
    orderNumber: (await db.order.findUnique({ where: { id: intent.orderId } }))?.orderNumber ?? "",
    orderStatus: "paid",
    intentStatus: "succeeded",
  };
}

/**
 * FIN-2b (2b.4) — inbound PAYOUT lifecycle events from the PSP.
 *
 * The provider confirms (or fails) a bank transfer we initiated. providerRef
 * resolution: try Payout.referenceNo first (the canonical platform reference —
 * what the mock PSP and payout-simulate echo); fall back to Payout.providerRef
 * (the transfer ref an admin recorded at mark-paid — some providers echo that
 * instead). Both lookups are documented PSP integration surface.
 *
 * Same claim-first race safety as the payment paths: assertTransition guards
 * the semantics, the conditional updateMany serializes concurrent deliveries,
 * and T4/T4f post inside the same Serializable tx as the status flip.
 */
async function processPayoutEvent(args: {
  provider: string;
  providerRef: string;
  eventType: "payout.succeeded" | "payout.failed";
  amountMinor: number;
  reason: string | null;
  logId: string;
}): Promise<ProcessResult> {
  const payout =
    (await db.payout.findUnique({ where: { referenceNo: args.providerRef } })) ??
    (await db.payout.findFirst({ where: { providerRef: args.providerRef } }));
  if (!payout) {
    throw new ApiError(404, "PAYOUT_NOT_FOUND", `No payout matches providerRef ${args.providerRef}`);
  }

  const toStatus = args.eventType === "payout.succeeded" ? "paid" : "failed";
  const dedupKey = `${toStatus === "paid" ? "payout.paid" : "payout.failed"}:${payout.id}`;

  // Idempotent replay: the provider re-delivered an event we already applied
  // (e.g. payout.succeeded for an already-paid payout) → ok + conflict flag,
  // never a raw 409 at the provider. Decision is recorded (processed=true).
  if (payout.status === toStatus) {
    await db.paymentWebhookLog.update({ where: { id: args.logId }, data: { processed: true } });
    return {
      ok: true,
      duplicate: true,
      payoutConflict: true,
      eventType: args.eventType,
      orderNumber: "",
      orderStatus: payout.status,
      intentStatus: "",
      payoutStatus: payout.status,
    };
  }

  // State machine guard (cheap, no locks): an illegal transition (e.g.
  // requested→paid — the money was never reserved by T3) is a hard 409. The
  // decision is recorded on the webhook row before throwing.
  assertTransition(payout.status, toStatus);

  // Amount guard BEFORE the claim (mirror of the payment paths).
  if (args.amountMinor !== payout.amountMinor) {
    throw new ApiError(409, "AMOUNT_MISMATCH", `Webhook amount ${args.amountMinor} does not match payout ${payout.amountMinor}`);
  }

  const seller = await db.seller.findUnique({ where: { id: payout.sellerId } });
  if (!seller) throw new ApiError(404, "NOT_FOUND", "Seller for payout not found");

  const at = new Date();
  // T4f reason: use the provider-supplied reason when present.
  const reason = args.reason ?? "provider reported failure";
  const subject = toStatus === "paid" ? `Payout ${payout.referenceNo} on the way` : `Payout ${payout.referenceNo} failed`;

  // Phase 1 (E2): the SAME hardening the payment paths already carry —
  //   • withSerializableTxRetry: bounded P2034 retry of the WHOLE tx with
  //     jittered exponential backoff, and 503 PAYMENT_TX_RETRY_EXHAUSTED on
  //     exhaustion (the PSP retries later; the delivery stays
  //     processed=false for this sweep) instead of a raw 500.
  //   • SET LOCAL statement_timeout = 10 s bounds lock waits.
  //   • notification/audit fan-out moved POST-COMMIT (the F1 anti-pattern:
  //     extra round-trips on the global client INSIDE the Serializable tx
  //     multiply pool pressure and hot-row contention).
  //   • timeout/maxWait (10 s/10 s, env-tunable) replace Prisma's 5 s defaults.
  // Retry-safety: the claim is the first write and the only gate; a retried tx
  // whose claim matches 0 rows is a no-op. Ledger dedupKeys backstop T4/T4f.
  const outcome = await withSerializableTxRetry(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '10s'");
    // Conditional claim — expectedFrom is "processing" per the state machine
    // (only processing payouts are awaiting provider confirmation). count 0
    // ⇒ lost race / concurrent admin action ⇒ empty-tx-return (rollback-by-
    // return: the claim was the only intended write and it wrote nothing).
    const claim = await tx.payout.updateMany({
      where: { id: payout.id, status: "processing" },
      data: { status: toStatus },
    });
    if (claim.count === 0) return { claimed: false as const };

    if (toStatus === "paid") {
      await tx.payout.update({ where: { id: payout.id }, data: { paidAt: at } });
      // T4 — clearing → bank; refreshWalletCache runs inside the recipe (tx).
      await postPayoutConfirmed({
        walletId: payout.walletId,
        payoutId: payout.id,
        referenceNo: payout.referenceNo,
        amountMinor: payout.amountMinor,
        tx,
      });
    } else {
      await tx.payout.update({ where: { id: payout.id }, data: { failReason: reason } });
      // T4f — reversal of T3 (clearing → back to seller payable).
      await postPayoutFailed({
        walletId: payout.walletId,
        payoutId: payout.id,
        referenceNo: payout.referenceNo,
        amountMinor: payout.amountMinor,
        reason,
        tx,
      });
    }

    return { claimed: true as const };
  });

  if (outcome.claimed) {
    // Phase 1 (E2): post-commit fan-out — seller notifications + audit live
    // OUTSIDE the Serializable tx. Stable per-event dedupKeys make a redelivery
    // converge; a failure here is logged and non-financial (never rolls back
    // committed ledger work).
    // FININT event tripwire (§6): T4 committed by the PROVIDER path — the
    // payout-reconciliation surface re-verifies it on the next debounced scan.
    if (toStatus === "paid") {
      finintPostCommitHook({ kind: "payout_paid", payoutId: payout.id, walletId: payout.walletId });
    }
    try {
      await notify({ event: toStatus === "paid" ? "payout.paid" : "payout.failed", channel: "email", recipient: seller.email, subject, dedupKey });
      await notify({ event: toStatus === "paid" ? "payout.paid" : "payout.failed", channel: "inapp", recipient: seller.email, subject, dedupKey });
      await logActivity({
        actorType: "system",
        action: toStatus === "paid" ? "payout.provider_confirmed" : "payout.provider_failed",
        entityType: "payout",
        entityId: payout.id,
        meta: { providerRef: args.providerRef, referenceNo: payout.referenceNo, amountMinor: payout.amountMinor },
      });
    } catch (e) {
      console.error(`[post-commit] payout ${payout.referenceNo} fan-out failed (non-financial, dedupKey-guarded):`, e instanceof Error ? e.message : e);
    }
  }

  const freshPayout = await db.payout.findUnique({ where: { id: payout.id } });
  const payoutStatus = freshPayout?.status ?? payout.status;

  if (!outcome.claimed) {
    // Lost the race (e.g. an admin transitioned the payout concurrently) —
    // answer ok with payoutConflict so the provider's retry converges; never
    // throw raw 5xx at a PSP. Decision recorded (processed=true).
    await db.paymentWebhookLog.update({ where: { id: args.logId }, data: { processed: true } });
    return {
      ok: true,
      duplicate: true,
      payoutConflict: true,
      eventType: args.eventType,
      orderNumber: "",
      orderStatus: payoutStatus,
      intentStatus: "",
      payoutStatus,
    };
  }

  await db.paymentWebhookLog.update({ where: { id: args.logId }, data: { processed: true } });
  return {
    ok: true,
    duplicate: false,
    eventType: args.eventType,
    orderNumber: "",
    orderStatus: payoutStatus,
    intentStatus: "",
    payoutStatus,
  };
}

export function webhookPayloadJson(body: unknown): string {
  return toJson(body);
}

// ============================================================================
// PART 2 / P2-CHG-C2 — WEBHOOK-PROCESSING ADMISSION CONTROL (2026-12-15)
// ----------------------------------------------------------------------------
// Every consumer above funnels through ONE choke point, so the gate covers
// the HTTP webhook route, the simulate rail and admin recovery identically.
// WHY (measured, performance/p2/webhook-flood-before*.json): 20 concurrent
// first-time payment.succeeded deliveries with NO admission bound produced
// 17×200 + 2×503 PAYMENT_TX_RETRY_EXHAUSTED + 1×500 in 10.9 s — each delivery
// opens a Serializable claim transaction that HOLDS a pool connection for its
// full (retry-inflated) duration, so a provider capture burst can monopolise
// the 6-connection pool (starving reads/checkout) and exhaust tx retries into
// hard failures the provider must re-deliver.
// WHAT: bounded FIFO admission around the WHOLE processor (gate BEFORE any
// DB work). CALIBRATED (performance/p2/webhook-flood-calib-4.json): at
// MAX_INFLIGHT=2 throughput collapsed to ~0.5/s (8/20 processed, 12 clean
// sheds); at 4 the burst processed 19/20 in 16.8 s (~1.13/s — parity with
// the unbounded-before 17/20 in 10.9 s) while holding ≤4 of the 6 pool
// connections (≥2 always free for reads/checkout) and reducing the before-
// pathology (2× PAYMENT_TX_RETRY_EXHAUSTED + 1×500 INTERNAL) to one clean
// retryable 503. Excess deliveries get a CLEAN retryable 503 WEBHOOK_BUSY +
// Retry-After (the PSP's documented retry schedule re-delivers) — never a
// raw 500 and never a silently lost financial event. Claim-first
// idempotency (unchanged) guarantees a re-delivery converges, never
// double-posts.
// SCOPE: single-process (same documented 1×1 topology as every gate here).
// ============================================================================
const WEBHOOK_MAX_INFLIGHT = Number(process.env.WEBHOOK_ADMISSION_MAX_INFLIGHT ?? 4);
const WEBHOOK_MAX_WAITING = Number(process.env.WEBHOOK_ADMISSION_MAX_WAITING ?? 32);
// Wait budget 15 s: processor throughput is wallet-row-serialisation-bound
// (~1.1/s measured), so a 10-delivery burst needs ~12 s to fully drain — the
// queue holds arrivals while ≤4 in-flight transactions work; bursts beyond
// the budget shed CLEANLY (503 WEBHOOK_BUSY + Retry-After → provider
// re-delivery) instead of hard-failing mid-transaction.
const WEBHOOK_WAIT_MS = Number(process.env.WEBHOOK_ADMISSION_WAIT_MS ?? 15_000);
const WEBHOOK_RETRY_AFTER_S = Number(process.env.WEBHOOK_ADMISSION_RETRY_AFTER_S ?? 5);

const webhookGate = admissionGate("payment-webhook", {
  maxInflight: WEBHOOK_MAX_INFLIGHT,
  maxWaiting: WEBHOOK_MAX_WAITING,
  waitMs: WEBHOOK_WAIT_MS,
});

function webhookBusy(msWaited: number) {
  return new ApiError(
    503,
    "WEBHOOK_BUSY",
    "Payment webhook processing is at capacity — delivery is queued for retry; please re-deliver this event later",
    { retriable: true, waitedMs: msWaited, maxInflight: WEBHOOK_MAX_INFLIGHT },
    { "Retry-After": String(WEBHOOK_RETRY_AFTER_S) }
  );
}

export async function processPaymentWebhook(input: Parameters<typeof processPaymentWebhookImpl>[0]): Promise<ProcessResult> {
  const { result } = await webhookGate.run(() => processPaymentWebhookImpl(input), webhookBusy);
  return result;
}
