// ============================================================================
// CURLEC TEST WORLD — deterministic in-process simulator (sandbox only)
// ============================================================================
// Purpose (payment-routing hardening Phase 8, spec §13 PHASE 2): the smoke
// test must "Mock the authenticated Curlec server-to-server verification
// response". This module IS that mock: a deterministic, in-memory Curlec/Razorpay-shaped
// world behind the SAME transport seam the real adapter's REST calls use.
//
//   • The REAL signature scheme is exercised end-to-end: events are signed
//     HMAC-SHA256(raw body, webhook secret) exactly as Curlec signs, and the
//     adapter's verifier (x-razorpay-signature header, constant-time compare)
//     authenticates them — the test does NOT bypass Stage A.
//   • The REAL Stage B path is exercised: the adapter's fetchPaymentEvidence /
//     fetchOrderEvidence call the transport, which routes here in test mode —
//     the processor's source-of-truth verification consumes this evidence.
//   • NOTHING here touches the network, and nothing here runs in production:
//     the transport gate (curlec.ts) only routes here when
//     CURLEC_TEST_MODE === "1", which the simulate-style routes additionally
//     guard with mockPspAllowed() (same production opt-in gate as the mock
//     PSP rails — F-13 fail-closed default).
//
// Evidence class (spec §16): "SIMULATED PSP VERIFIED" — the provider adapter
// simulation confirms the intended lifecycle; no genuine Curlec transaction
// is executed. Never presented as an actual bank settlement.
// ============================================================================

import { createHmac } from "node:crypto";

export const CURLEC_TEST_MODE_ENV = "CURLEC_TEST_MODE";
export const CURLEC_TEST_WEBHOOK_SECRET_FALLBACK = "curlec_test_webhook_secret_demo";

/** Sandbox webhook secret for the test world: env first, documented demo
 *  fallback second (sandbox-only; production requires the real secret).
 *  PRODUCTION GUARD (2026-12-29): the fallback constant is PUBLIC source —
 *  a production verifier keyed on it would accept forged webhooks, so in
 *  production a real CURLEC_WEBHOOK_SECRET (≥16 chars) is REQUIRED and the
 *  call throws fail-closed instead of silently using the demo constant. */
export function curlecTestWebhookSecret(): string {
  const secret = process.env.CURLEC_WEBHOOK_SECRET;
  if (process.env.NODE_ENV === "production") {
    if (!secret || secret.length < 16) {
      throw new Error(
        "CURLEC_TEST_WEBHOOK_SECRET_UNSET: production requires a real CURLEC_WEBHOOK_SECRET — the documented demo constant is public and forgeable",
      );
    }
    return secret;
  }
  return secret || CURLEC_TEST_WEBHOOK_SECRET_FALLBACK;
}

/** Env-based test-mode toggle. PRODUCTION GUARD (2026-12-29): test mode is
 *  REFUSED in production — the test world's simulated money events and the
 *  demo webhook secret can never verify real Curlec traffic there. */
export function curlecTestModeEnabled(): boolean {
  const enabled = process.env[CURLEC_TEST_MODE_ENV] === "1" || process.env[CURLEC_TEST_MODE_ENV] === "true";
  if (enabled && process.env.NODE_ENV === "production") {
    console.error(
      `[curlec] SECURITY: ${CURLEC_TEST_MODE_ENV}=1 is set in production — refusing the test world (money-event simulation cannot run there)`,
    );
    return false;
  }
  return enabled;
}

/** Setting-backed test-mode toggle (sandbox/ops rail — no restart needed).
 *  TRUE when env OR Setting psp.curlec.test_mode is explicitly true.
 *  PRODUCTION GUARD (2026-12-29): a Setting row flipped on in production is
 *  ignored — same refusal as the env toggle (which logs loudly there). */
export const CURLEC_TEST_MODE_SETTING_KEY = "psp.curlec.test_mode";

export async function curlecTestModeActive(): Promise<boolean> {
  if (curlecTestModeEnabled()) return true;
  if (process.env.NODE_ENV === "production") return false; // refused — see the env guard above
  try {
    const { db } = await import("@/lib/db");
    const { parseJson } = await import("@/lib/json");
    const row = await db.setting.findUnique({ where: { key: CURLEC_TEST_MODE_SETTING_KEY } });
    return parseJson<boolean>(row?.valueJson, false) === true;
  } catch {
    return false; // DB unavailable → env-only determination
  }
}

// ---------------------------------------------------------------------------
// In-memory Curlec-shaped entities (Razorpay-compatible field names)
// ---------------------------------------------------------------------------

type TestOrder = {
  id: string;
  amount: number; // integer minor units (sen)
  currency: string;
  receipt: string; // the NOMOFEE PaymentGroup.ref stamped at creation
  status: "created" | "paid";
  created_at: number;
  /** Curlec Route transfers attached to the order (MODE A evidence). */
  transfers: TestTransfer[];
};

type TestPayment = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: "created" | "authorized" | "captured" | "failed" | "refunded";
  method: string;
  created_at: number;
  fee: number; // processing charge the provider reports (minor units)
};

type TestTransfer = {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  on_hold: boolean;
  status: "processing" | "processed" | "failed";
  recipient: string;
  created_at: number;
};

type TestRefund = {
  id: string;
  payment_id: string;
  amount: number;
  currency: string;
  status: "processed" | "failed";
  created_at: number;
  notes: Record<string, string>;
};

const g = globalThis as typeof globalThis & { __curlecTestWorld?: Map<string, unknown> };

function world(): Map<string, unknown> {
  g.__curlecTestWorld ??= new Map<string, unknown>();
  return g.__curlecTestWorld;
}

function orders(): TestOrder[] {
  const w = world();
  if (!w.has("orders")) w.set("orders", [] as TestOrder[]);
  return w.get("orders") as TestOrder[];
}
function payments(): TestPayment[] {
  const w = world();
  if (!w.has("payments")) w.set("payments", [] as TestPayment[]);
  return w.get("payments") as TestPayment[];
}
function transfers(): TestTransfer[] {
  const w = world();
  if (!w.has("transfers")) w.set("transfers", [] as TestTransfer[]);
  return w.get("transfers") as TestTransfer[];
}
function refunds(): TestRefund[] {
  const w = world();
  if (!w.has("refunds")) w.set("refunds", [] as TestRefund[]);
  return w.get("refunds") as TestRefund[];
}

function tok(prefix: string): string {
  const n = Math.floor(Math.random() * 1e9) + Date.now() % 1e6;
  return `${prefix}_${n.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Test-world operations (the "provider side" the simulate/test drivers call)
// ---------------------------------------------------------------------------

/** Create a provider order — mirrors POST /orders. */
export function testCreateOrder(input: { receipt: string; amountMinor: number; currency?: string }): TestOrder {
  if (input.amountMinor <= 0 || !Number.isSafeInteger(input.amountMinor)) {
    throw new Error("curlec test world: invalid amount");
  }
  const order: TestOrder = {
    id: tok("order"),
    amount: input.amountMinor,
    currency: input.currency ?? "MYR",
    receipt: input.receipt,
    status: "created",
    created_at: Math.floor(Date.now() / 1000),
    transfers: [],
  };
  orders().push(order);
  return order;
}

/** Capture a payment against an order — the buyer completing payment. Returns
 *  the payment entity; webhook emission is a separate explicit step so the
 *  driver controls event timing (delayed/duplicate delivery testing). */
export function testCapturePayment(input: {
  providerOrderId: string;
  amountMinor?: number;
  feeMinor?: number;
  fail?: boolean;
}): TestPayment {
  const order = orders().find((o) => o.id === input.providerOrderId);
  if (!order) throw new Error("curlec test world: unknown order");
  const payment: TestPayment = {
    id: tok("pay"),
    order_id: order.id,
    amount: input.amountMinor ?? order.amount,
    currency: order.currency,
    status: input.fail ? "failed" : "captured",
    method: "fpx",
    created_at: Math.floor(Date.now() / 1000),
    fee: input.feeMinor ?? 0,
  };
  payments().push(payment);
  if (!input.fail && payment.status === "captured") order.status = "paid";
  return payment;
}

/** Build the webhook event JSON for a payment event, Curlec/Razorpay-shaped:
 *  { event: "payment.captured", payload: { payment: { entity: {…} } } }. */
export function testBuildPaymentEvent(payment: TestPayment): { rawBody: string; eventType: string } {
  const eventType = payment.status === "captured" ? "payment.captured" : "payment.failed";
  const entity = {
    id: payment.id,
    order_id: payment.order_id,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    method: payment.method,
    fee: payment.fee,
    created_at: payment.created_at,
  };
  const body = { event: eventType, payload: { payment: { entity } }, created_at: Math.floor(Date.now() / 1000) };
  return { rawBody: JSON.stringify(body), eventType };
}

export function testSignatureFor(rawBody: string): string {
  return createHmac("sha256", curlecTestWebhookSecret()).update(rawBody, "utf8").digest("hex");
}

/** Create a Curlec Route transfer against an order (MODE A evidence). */
export function testCreateTransfer(input: { providerOrderId: string; amountMinor: number; recipient: string; onHold?: boolean }): TestTransfer {
  const order = orders().find((o) => o.id === input.providerOrderId);
  if (!order) throw new Error("curlec test world: unknown order");
  const t: TestTransfer = {
    id: tok("trf"),
    order_id: order.id,
    amount: input.amountMinor,
    currency: order.currency,
    on_hold: input.onHold ?? true,
    status: "processing",
    recipient: input.recipient,
    created_at: Math.floor(Date.now() / 1000),
  };
  transfers().push(t);
  order.transfers.push(t);
  return t;
}

/** Release a held transfer (delivery-gated MODE B external release). */
export function testReleaseTransfer(transferId: string): TestTransfer | null {
  const t = transfers().find((x) => x.id === transferId);
  if (!t) return null;
  t.on_hold = false;
  t.status = "processed";
  return t;
}

/** Execute a refund against a captured payment — the RefundAdapter target. */
export function testExecuteRefund(input: { paymentId: string; amountMinor: number; notes?: Record<string, string> }): TestRefund {
  const payment = payments().find((p) => p.id === input.paymentId);
  if (!payment) throw new Error("curlec test world: unknown payment");
  if (payment.status !== "captured") throw new Error("curlec test world: payment not captured");
  if (input.amountMinor <= 0 || input.amountMinor > payment.amount) {
    throw new Error("curlec test world: refund amount invalid");
  }
  const refund: TestRefund = {
    id: tok("rfnd"),
    payment_id: payment.id,
    amount: input.amountMinor,
    currency: payment.currency,
    status: "processed",
    created_at: Math.floor(Date.now() / 1000),
    notes: input.notes ?? {},
  };
  refunds().push(refund);
  payment.amount -= input.amountMinor;
  if (payment.amount === 0) payment.status = "refunded";
  return refund;
}

/** Get-order/payment/transfer/refund accessors for the adapter's transport. */
export const testWorld = {
  getOrder(id: string): TestOrder | null {
    return orders().find((o) => o.id === id) ?? null;
  },
  getOrderByReceipt(receipt: string): TestOrder | null {
    return orders().find((o) => o.receipt === receipt) ?? null;
  },
  getPayment(id: string): TestPayment | null {
    return payments().find((p) => p.id === id) ?? null;
  },
  getTransfer(id: string): TestTransfer | null {
    return transfers().find((t) => t.id === id) ?? null;
  },
  getTransferForOrder(orderId: string): TestTransfer | null {
    return transfers().find((t) => t.order_id === orderId) ?? null;
  },
  getRefund(id: string): TestRefund | null {
    return refunds().find((r) => r.id === id) ?? null;
  },
  reset(): void {
    world().clear();
  },
};
