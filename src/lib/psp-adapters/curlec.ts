// ============================================================================
// CURLEC (Razorpay Malaysia) ADAPTER — payment-routing hardening Phase 3
// ============================================================================
// Production plug-in point 1 of src/lib/psp.ts, now implemented for Curlec
// (Razorpay-compatible Curlec Malaysia rails):
//
//   • createCheckoutSession — POST {CURLEC_API_BASE}/orders (Basic auth
//     key_id:key_secret, amounts in integer sen, receipt = the canonical
//     PaymentGroup.ref, notes carry the provider/order mapping). Returns the
//     provider order id; the caller stamps it onto PaymentGroup.providerOrderRef.
//   • verifyWebhookSignature — Stage A: Curlec's official webhook scheme,
//     x-razorpay-signature: HMAC-SHA256(secret, raw body) hex, constant-time
//     compare. The body is parsed ONLY after the compare succeeds.
//   • fetchPaymentEvidence / fetchOrderEvidence — Stage B: server-to-server
//     GET /payments/:id and GET /orders/:id; the processor consumes this as
//     the independent source-of-truth (captured status, amount, currency,
//     order binding via receipt = group ref).
//
// CREDENTIAL RESOLUTION (env first, staged vault second):
//   CURLEC_KEY_ID / CURLEC_KEY_SECRET / CURLEC_WEBHOOK_SECRET
//   → PspCredential rows staged via the admin Payment Gateway console
//     (readStagedPspCredentials("curlec", environment) — the documented
//     single read point). Secrets never leave the server; masked display only.
//
// TEST MODE (CURLEC_TEST_MODE=1): the transport routes to the deterministic
// in-process simulator (curlec-test.ts) instead of the network, so the full
// two-stage verification lifecycle is exercisable in sandbox with REAL
// signature/verification code paths (evidence class: SIMULATED PSP VERIFIED).
// Test mode is additionally gated by mockPspAllowed() at the simulate-style
// entry points — in production it fails closed exactly like the mock rails.
//
// UNSUPPORTED-CAPABILITY DISCIPLINE (spec §2.2): when credentials are absent
// the adapter returns { valid:false, reason:"PSP_NOT_CONFIGURED" } from the
// verifier and throws PspAdapterError(PSP_NOT_CONFIGURED) from every network
// capability — it can NEVER execute against the network half-configured, and
// the processor fails CLOSED for the corresponding high-risk mutation.
//
// Curlec Route transfers (MODE A evidence) are read-only surfaces here:
// fetchOrderEvidence surfaces attached transfers; T7 posting happens ONLY on
// positive provider evidence (see settlement-policy.ts / process.ts wiring —
// a transfer that was never confirmed by the provider is never mirrored).
//
// ENDPOINT SURFACE: bases are env-configurable (CURLEC_API_BASE) so ops can
// pin the exact merchant-approved URLs without code changes. The paths below
// follow the Razorpay-compatible Curlec API family (orders, payments,
// refunds, transfers) — see docs/assessment/2026-12-14-payment-routing-*
// §3 for the honest capability status before production activation.
// ============================================================================

import { createHmac } from "node:crypto";
import {
  curlecTestModeActive,
  curlecTestModeEnabled,
  curlecTestWebhookSecret,
  testCreateOrder,
  testCreateTransfer,
  testExecuteRefund,
  testWorld,
} from "./curlec-test";
import {
  PspAdapterError,
  type PspCheckoutSession,
  type PspCheckoutSessionInput,
  type PspOrderEvidence,
  type PspPaymentEvidence,
  type PspProvider,
  type PspWebhookVerdict,
} from "@/lib/psp";
import { safeEqualHex } from "@/lib/password";

const CURLEC_API_BASE = process.env.CURLEC_API_BASE || "https://api.curlec.com";
const CURLEC_V1 = `${CURLEC_API_BASE}/v1`;

// PART 2 / P2-CHG-E1 — provider transport timeout (was: bare fetch, no
// timeout — a hung Curlec endpoint would stall checkout session creation and
// Stage-B evidence fetches indefinitely). Default 10 s per call; the
// fail-closed error paths (502 PSP_UPSTREAM_ERROR / 502 PSP_EVIDENCE_UNAVAILABLE)
// take over on abort exactly like a network refusal. Env-overridable.
const CURLEC_TIMEOUT_MS = Number(process.env.CURLEC_TIMEOUT_MS ?? 10_000);

/** Raw JSON type for provider responses (Razorpay-shaped subsets). */
type CurlecEnvelope = { error?: { description?: string; code?: string } };

export type CurlecCredentials = {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  source: "env" | "vault" | "test";
};

/** Resolve Curlec credentials: env → staged vault → test world (env OR the
 *  Setting-backed test-mode toggle — no restart needed to activate the
 *  simulated rails). Null when nothing is configured (fail closed upstream). */
export async function resolveCurlecCredentials(): Promise<CurlecCredentials | null> {
  if (curlecTestModeEnabled() || (await curlecTestModeActive())) {
    // curlecTestWebhookSecret() carries the production guard (real secret
    // required there; the demo constant is dev/sandbox-only) — the inline
    // demo literal previously duplicated here bypassed it.
    return { keyId: "test_key", keySecret: "test_secret", webhookSecret: curlecTestWebhookSecret(), source: "test" };
  }
  const keyId = process.env.CURLEC_KEY_ID;
  const keySecret = process.env.CURLEC_KEY_SECRET;
  const webhookSecret = process.env.CURLEC_WEBHOOK_SECRET;
  if (keyId && keySecret && webhookSecret) {
    return { keyId, keySecret, webhookSecret, source: "env" };
  }
  if (keyId && keySecret) {
    // Webhook secret may arrive only via the vault — keep env pair as base.
    const vault = await readVaultCredentials("live");
    const secret = vault?.webhook_secret || webhookSecret;
    if (secret) return { keyId, keySecret, webhookSecret: secret, source: "env" };
  }
  const vault = await readVaultCredentials(process.env.NODE_ENV === "production" ? "live" : "sandbox");
  if (vault?.merchant_id && vault?.api_key && vault?.api_secret) {
    return {
      keyId: vault.api_key,
      keySecret: vault.api_secret,
      webhookSecret: vault.webhook_secret || webhookSecret || "",
      source: "vault",
    };
  }
  return null;
}

async function readVaultCredentials(environment: "sandbox" | "live"): Promise<Record<string, string> | null> {
  // DYNAMIC import (CLIENT-GRAPH DISCIPLINE): psp.ts's lazy adapter registry is
  // statically traced by the client bundler, so this module's static imports
  // must stay client-safe. The vault pulls db + api.ts + node-only modules —
  // it loads ONLY at call time on the server.
  const { readStagedPspCredentials } = await import("../psp-credential-vault");
  return readStagedPspCredentials("curlec", environment);
}

/** Sync env-only configuration check (PspProvider.isConfigured). */
function isCurlecEnvConfigured(): boolean {
  return Boolean(process.env.CURLEC_KEY_ID && process.env.CURLEC_KEY_SECRET && process.env.CURLEC_WEBHOOK_SECRET);
}

/** Full async configured check (env OR vault OR test mode). */
export async function isCurlecConfigured(): Promise<boolean> {
  return (await resolveCurlecCredentials()) !== null;
}

// ---------------------------------------------------------------------------
// REST plumbing (fetch only — no SDK; routes to the test world when enabled)
// ---------------------------------------------------------------------------

function authHeader(creds: CurlecCredentials): string {
  return `Basic ${Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString("base64")}`;
}

/** GET a Curlec resource through the transport seam. */
async function curlecGet<T extends CurlecEnvelope>(path: string): Promise<T> {
  const creds = await resolveCurlecCredentials();
  if (!creds) throw new PspAdapterError(503, "PSP_NOT_CONFIGURED", "Curlec credentials are not configured");
  if (creds.source === "test") {
    const json = testGet(path) as T & CurlecEnvelope;
    if (json.error) {
      throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} failed: ${json.error.description ?? "unknown error"}`);
    }
    return json;
  }
  let res: Response;
  try {
    res = await fetch(`${CURLEC_V1}${path}`, {
      method: "GET",
      headers: { Authorization: authHeader(creds), "Content-Type": "application/json" },
      signal: AbortSignal.timeout(CURLEC_TIMEOUT_MS),
    });
  } catch (e) {
    throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  const json = (await res.json().catch(() => ({}))) as T;
  if (!res.ok || json.error) {
    throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} failed (${res.status}): ${json.error?.description ?? res.statusText}`);
  }
  return json;
}

/** POST a Curlec resource with an idempotency key. */
async function curlecPost<T extends CurlecEnvelope>(path: string, body: Record<string, unknown>, idempotencyKey: string): Promise<T> {
  const creds = await resolveCurlecCredentials();
  if (!creds) throw new PspAdapterError(503, "PSP_NOT_CONFIGURED", "Curlec credentials are not configured");
  if (creds.source === "test") {
    const json = testPost(path, body, idempotencyKey) as T & CurlecEnvelope;
    if (json.error) {
      throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} failed: ${json.error.description ?? "unknown error"}`);
    }
    return json;
  }
  let res: Response;
  try {
    res = await fetch(`${CURLEC_V1}${path}`, {
      method: "POST",
      headers: {
        Authorization: authHeader(creds),
        "Content-Type": "application/json",
        // Provider-side idempotency: retries converge on the same order/refund.
        "X-Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CURLEC_TIMEOUT_MS),
    });
  } catch (e) {
    throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  const json = (await res.json().catch(() => ({}))) as T;
  if (!res.ok || json.error) {
    throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", `Curlec ${path} failed (${res.status}): ${json.error?.description ?? res.statusText}`);
  }
  return json;
}

// --- test-world transport routing (GET) -----------------------------------
function testGet(path: string): CurlecEnvelope & Record<string, unknown> {
  // /payments/:id | /orders/:id | /transfers/:id | /refunds/:id
  const m = /^\/(payments|orders|transfers|refunds)\/([^/?]+)$/.exec(path);
  if (!m) return { error: { description: `curlec test world: unsupported path ${path}` } };
  const [, kind, id] = m;
  if (kind === "orders") {
    const o = testWorld.getOrder(id);
    if (!o) return { error: { description: "order not found" } };
    return {
      id: o.id, amount: o.amount, currency: o.currency, receipt: o.receipt,
      status: o.status, created_at: o.created_at,
      transfers: o.transfers.map((t) => ({ id: t.id, amount: t.amount, currency: t.currency, on_hold: t.on_hold, status: t.status, recipient: t.recipient, created_at: t.created_at })),
    };
  }
  if (kind === "payments") {
    const p = testWorld.getPayment(id);
    if (!p) return { error: { description: "payment not found" } };
    return { id: p.id, order_id: p.order_id, amount: p.amount, currency: p.currency, status: p.status, method: p.method, fee: p.fee, created_at: p.created_at };
  }
  if (kind === "transfers") {
    const t = testWorld.getTransfer(id);
    if (!t) return { error: { description: "transfer not found" } };
    return { id: t.id, order_id: t.order_id, amount: t.amount, currency: t.currency, on_hold: t.on_hold, status: t.status, recipient: t.recipient, created_at: t.created_at };
  }
  const r = testWorld.getRefund(id);
  if (!r) return { error: { description: "refund not found" } };
  return { id: r.id, payment_id: r.payment_id, amount: r.amount, currency: r.currency, status: r.status, created_at: r.created_at };
}

// --- test-world transport routing (POST) ----------------------------------
function testPost(path: string, body: Record<string, unknown>, _idempotencyKey: string): CurlecEnvelope & Record<string, unknown> {
  if (path === "/orders") {
    const o = testCreateOrder({ receipt: String(body.receipt ?? ""), amountMinor: Number(body.amount ?? 0), currency: String(body.currency ?? "MYR") });
    return { id: o.id, amount: o.amount, currency: o.currency, receipt: o.receipt, status: o.status };
  }
  if (path === "/refunds") {
    try {
      const r = testExecuteRefund({
        paymentId: String(body.payment_id ?? ""),
        amountMinor: Number(body.amount ?? 0),
        notes: { idempotency_key: String((body.notes as Record<string, unknown> | undefined)?.idempotency_key ?? "") },
      });
      return { id: r.id, payment_id: r.payment_id, amount: r.amount, currency: r.currency, status: r.status };
    } catch (e) {
      return { error: { description: e instanceof Error ? e.message : String(e) } };
    }
  }
  if (path === "/transfers") {
    const t = testCreateTransfer({
      providerOrderId: String(body.order_id ?? ""),
      amountMinor: Number(body.amount ?? 0),
      recipient: String(body.account ?? ""),
      onHold: body.on_hold === true,
    });
    if (!t) return { error: { description: "transfer failed" } };
    return { id: t.id, order_id: t.order_id, amount: t.amount, currency: t.currency, on_hold: t.on_hold, status: t.status };
  }
  return { error: { description: `curlec test world: unsupported path ${path}` } };
}

// ---------------------------------------------------------------------------
// Capability 1 — provider order creation (checkout session)
// ---------------------------------------------------------------------------

type CurlecOrder = { id: string; amount: number; currency: string; receipt: string; status: string } & CurlecEnvelope;

/** Create a Curlec order for one PaymentGroup. CONTRACT: the canonical group
 *  ref is stamped as `receipt` (and in notes), echoed back on every order
 *  fetch, so the webhook verifier resolves the group without trusting the
 *  webhook's own references. providerRef = the group ref (internal canonical);
 *  the Curlec order id is returned as providerOrderRef for the new column. */
async function createCheckoutSession(input: PspCheckoutSessionInput): Promise<PspCheckoutSession & { providerOrderRef: string }> {
  const creds = await resolveCurlecCredentials();
  const order = await curlecPost<CurlecOrder>(
    "/orders",
    {
      amount: input.amountMinor,
      currency: input.currency,
      receipt: input.groupRef,
      notes: { nomo_ref: input.groupRef, provider: input.provider, commission_minor: input.commissionMinor },
      // MODE A: per-seller split transfers when the seller is linked at the
      // provider. Capability NOT confirmed for every merchant agreement →
      // the payload carries transfer targets ONLY when explicitly provided;
      // the processor never assumes a transfer happened without evidence.
      ...(input.sellers.length === 1 && input.sellers[0].pspAccountId
        ? { transfers: [{ account: input.sellers[0].pspAccountId, amount: Math.max(0, input.amountMinor - input.commissionMinor), currency: input.currency, on_hold: true }] }
        : {}),
    },
    `checkout:${input.groupRef}`
  );
  if (!order.id) {
    throw new PspAdapterError(502, "PSP_UPSTREAM_ERROR", "Curlec order creation returned no order id");
  }
  const redirectUrl =
    creds?.source === "test"
      ? // Sandbox: the platform pay page plays the Curlec hosted checkout
        // (the simulate rail drives the test world behind the same adapter).
        `/pay/${input.groupRef}`
      : `${process.env.CURLEC_CHECKOUT_BASE || "https://checkout.curlec.com/pay"}?order_id=${encodeURIComponent(order.id)}&key_id=${encodeURIComponent(creds?.keyId ?? "")}`;
  return { redirectUrl, providerRef: input.groupRef, providerOrderRef: order.id };
}

// ---------------------------------------------------------------------------
// Capability 2 — Stage A webhook signature verification
// ---------------------------------------------------------------------------

type CurlecEvent = {
  event?: string;
  created_at?: number;
  payload?: { payment?: { entity?: Record<string, unknown> }; payout?: { entity?: Record<string, unknown> } };
};

/** Curlec event → the platform's internal webhook vocabulary (process.ts
 *  contract). Unmapped events ack 200 without state mutation. */
export function mapCurlecEventType(type: string | undefined): string | undefined {
  switch (type) {
    case "payment.captured":
      return "payment.succeeded";
    case "payment.failed":
      return "payment.failed";
    case "payout.processed":
    case "payout.succeeded":
      return "payout.succeeded";
    case "payout.failed":
    case "payout.reversed":
      return "payout.failed";
    default:
      return undefined; // payment.authorized, refund.processed, … — acknowledged, no money state
  }
}

/** Verify a Curlec webhook delivery (offline-testable, no network).
 *
 *  Scheme (Curlec/Razorpay official construction):
 *    header  x-razorpay-signature: <hexHmac>
 *    signed  payload = the RAW request body EXACTLY as received
 *    expected = HMAC-SHA256(CURLEC_WEBHOOK_SECRET, rawBody) hex
 *  • constant-time compare (safeEqualHex → timingSafeEqual);
 *  • the body is parsed ONLY AFTER the compare succeeds;
 *  • Curlec emits no signing timestamp → the replay window is enforced by the
 *    processor against the event's created_at (when present) and by the
 *    claim-first idempotency machinery for replays;
 *  • returns { valid:false, reason:"PSP_NOT_CONFIGURED" } when the webhook
 *    secret is unavailable — the processor maps that to a 503 fail-closed. */
async function verifyWebhookSignature(req: Request, rawBody: string): Promise<PspWebhookVerdict> {
  const creds = await resolveCurlecCredentials();
  if (!creds || !creds.webhookSecret) return { valid: false, reason: "PSP_NOT_CONFIGURED" };

  const header = req.headers.get("x-razorpay-signature") ?? "";
  if (!header) return { valid: false };

  const expected = createHmac("sha256", creds.webhookSecret).update(rawBody, "utf8").digest("hex");
  if (!safeEqualHex(header.toLowerCase(), expected)) return { valid: false };

  // Body may be trusted now (authenticated by the compare above).
  let evt: CurlecEvent;
  try {
    evt = JSON.parse(rawBody) as CurlecEvent;
  } catch {
    return { valid: false };
  }
  if (!evt || typeof evt !== "object" || !evt.event) return { valid: false };

  const payment = evt.payload?.payment?.entity;
  const payout = evt.payload?.payout?.entity;
  const entity = payment ?? payout ?? {};
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

  const eventType = mapCurlecEventType(evt.event);
  return {
    valid: true,
    eventId: str(entity.id) ? `evt_${str(entity.id)}` : undefined,
    // providerRef = the provider ORDER id (mapped onto PaymentGroup.providerOrderRef);
    // the internal group ref arrives via Stage B order receipt.
    providerRef: str((entity as Record<string, unknown>).order_id) ?? str(entity.id),
    ...(eventType ? { eventType } : {}),
    ...(num(entity.amount) != null ? { amountMinor: num(entity.amount) } : {}),
    ...(str(entity.currency) ? { currency: str(entity.currency) } : {}),
    ...(str(entity.id) ? { paymentId: str(entity.id) } : {}),
    ...(num(evt.created_at) != null ? { ts: num(evt.created_at)! * 1000 } : { ts: Date.now() }),
  };
}

// ---------------------------------------------------------------------------
// Capability 3+4 — Stage B server-to-server source-of-truth evidence
// ---------------------------------------------------------------------------

type CurlecPayment = { id: string; order_id: string; amount: number; currency: string; status: string; created_at?: number; fee?: number } & CurlecEnvelope;
type CurlecOrderFull = { id: string; amount: number; currency: string; receipt: string; status: string; created_at?: number; transfers?: { id: string; amount: number; currency: string; on_hold: boolean; status: string; recipient: string }[] } & CurlecEnvelope;

/** Fetch payment evidence — the Stage B authority for payment.succeeded. */
async function fetchPaymentEvidence(paymentId: string): Promise<PspPaymentEvidence> {
  const p = await curlecGet<CurlecPayment>(`/payments/${encodeURIComponent(paymentId)}`);
  return {
    paymentId: p.id,
    providerOrderId: p.order_id,
    status: p.status,
    amountMinor: p.amount,
    currency: p.currency,
    createdAt: p.created_at != null ? p.created_at * 1000 : undefined,
  };
}

/** Fetch order evidence — maps the provider order id to the internal group ref
 *  (receipt) and surfaces attached Curlec Route transfers (MODE A evidence). */
async function fetchOrderEvidence(providerOrderId: string): Promise<PspOrderEvidence & { transfers?: { id: string; amountMinor: number; onHold: boolean; status: string; recipient: string }[] }> {
  const o = await curlecGet<CurlecOrderFull>(`/orders/${encodeURIComponent(providerOrderId)}`);
  return {
    providerOrderId: o.id,
    status: o.status,
    amountMinor: o.amount,
    currency: o.currency,
    receipt: o.receipt,
    ...(o.transfers
      ? {
          transfers: o.transfers.map((t) => ({ id: t.id, amountMinor: t.amount, onHold: t.on_hold, status: t.status, recipient: t.recipient })),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Curlec refund adapter (RefundAdapter implementation for psp-refund.ts)
// ---------------------------------------------------------------------------

type CurlecRefund = { id: string; payment_id?: string; amount: number; currency: string; status: string } & CurlecEnvelope;

/** Idempotency-key → executed refund map for getRefundStatus. In test mode the
 *  test world IS the record; against the real API the refund fetch by payment
 *  id serves recovery. */
async function executeRefund(input: { idempotencyKey: string; providerRef: string; providerPaymentId?: string | null; amountMinor: number; currency: string }): Promise<{ refundId: string; status: "succeeded" | "failed" | "pending"; detail?: string }> {
  if (!input.providerPaymentId) {
    throw new PspAdapterError(422, "PSP_REFUND_TARGET_MISSING", "Curlec refund requires the provider payment id (providerPaymentId)");
  }
  const r = await curlecPost<CurlecRefund>(
    "/refunds",
    { payment_id: input.providerPaymentId, amount: input.amountMinor, currency: input.currency, notes: { idempotency_key: input.idempotencyKey } },
    input.idempotencyKey
  );
  if (r.error) return { refundId: "", status: "failed", detail: r.error.description };
  return { refundId: r.id, status: r.status === "processed" ? "succeeded" : "pending", detail: r.status };
}

async function getRefundStatus(input: { idempotencyKey: string }): Promise<{ refundId: string; status: "succeeded" | "failed" | "pending"; detail?: string } | null> {
  // Recovery query: refund lookup by idempotency notes is not a documented
  // Curlec surface → return null (unknown) and let the reconciliation case
  // re-derive from the payment entity (amount already refunded). HONEST
  // UNKNOWN — never a fabricated success.
  void input;
  return null;
}

/** RefundAdapter registration object for REFUND_ADAPTERS (psp-refund.ts). */
export const curlecRefundAdapter = {
  id: "curlec",
  get sandboxOnly() {
    return !(process.env.CURLEC_KEY_ID && process.env.CURLEC_KEY_SECRET) && !curlecTestModeEnabled();
  },
  executeRefund,
  getRefundStatus,
};

// ---------------------------------------------------------------------------
// Adapter registration object (consumed by the lazy registry in psp.ts)
// ---------------------------------------------------------------------------

export const curlecAdapter: PspProvider = {
  id: "curlec",
  // A real PSP is never sandbox-only once configured; while unconfigured the
  // gate must NOT treat "curlec" as mock rails in production (fail closed).
  get sandboxOnly() {
    return !isCurlecEnvConfigured() && !curlecTestModeEnabled();
  },
  label: "Curlec (FPX / DuitNow)",
  isConfigured: isCurlecEnvConfigured,
  isConfiguredAsync: isCurlecConfigured,
  createCheckoutSession: createCheckoutSession as PspProvider["createCheckoutSession"],
  verifyWebhookSignature,
  fetchPaymentEvidence,
  fetchOrderEvidence,
};
