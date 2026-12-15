// ============================================================================
// CHECKOUT ADMISSION GATE (mission: production-readiness remediation, F2)
// ----------------------------------------------------------------------------
// WHY THIS EXISTS — measured evidence, not speculation:
//   • At 20 concurrent checkouts every request succeeded (p50 4.21 s, p95
//     4.93 s). At 40 concurrent, 17/40 requests died as RAW 500s
//     (P2028 interactive-tx timeout ×13 in the remediation retest, P2034 ×14 earlier,
//     P2024 pool timeout ×4 across the ramp+rush windows) —
//     performance/REPORT.md §5.1–5.2. The system had NO clean overload path:
//     buyers saw infrastructure errors instead of "busy, retry in Ns".
//
// WHAT IT DOES:
//   • Bounds the number of checkout creations actually executing against the
//     DB (semaphore). Excess arrivals WAIT in a bounded FIFO queue (queue time
//     is measured separately from processing time and returned to the caller).
//   • When the queue is full or the bounded wait expires, the buyer gets a
//     CLEAN, retryable `503 CHECKOUT_BUSY` with a `Retry-After` header —
//     never a raw 500. Carts are untouched (the gate runs before any write),
//     and the client's Idempotency-Key survives retries so a replay after a
//     busy response converges on the same checkout.
//   • Retry-storm damping: shedding excess arrivals (instead of letting them
//     burn 5-second DB transactions that end in 500) removes the feedback loop
//     where every retry costs a full pool connection. The 503 + Retry-After
//     contract gives clients a bounded backoff target.
//
// PART 2 / P2-CHG-C1 (2026-12-15): the semaphore itself moved to the shared
// primitive lib/admission.ts so payment-webhook processing and EasyParcel
// booking can share ONE implementation (no competing copies). This module
// keeps the exact public contract, env var names and CHECKOUT_BUSY error
// semantics — behaviour-identical to the original in-file implementation.
//
// P2-CHG-C1 (recalibration): DEFAULT_MAX_INFLIGHT 8 → 6, restored to the
// design invariant MAX_INFLIGHT ≤ Prisma pool. The original "8 < pool 10"
// rationale predated Part 1's measured pool of 6 (2 processes × 6, §A.3);
// 8 admitted transactions contended for 6 connections (two waited on pool
// acquisition inside their gate slot). At 6 the queue absorbs arrivals BEFORE
// they touch the pool. Measured before/after: C=8 and C=16 waves complete
// with identical outcomes under both settings (performance/p2/checkout-*.json).
// Env override unchanged: CHECKOUT_ADMISSION_MAX_INFLIGHT.
//
// SCOPE + HONEST LIMITS (do not remove this note):
//   • SINGLE-PROCESS. Like lib/ratelimit.ts, this semaphore coordinates one
//     Next.js server process only. Multi-instance deployments need a shared
//     admission control (DB advisory lock / Redis) BEFORE horizontal scaling —
//     the current intended topology is 1 instance × 1 process, where this is
//     exact. See performance/REPORT.md §4 (connection budget) — do not scale
//     horizontally until a cross-instance gate + connection budget exist.
//   • Thresholds are derived from THIS sandbox's measured behaviour (dev-mode,
//     combined environment, remote DB). Re-derive them in staging before
//     treating them as production numbers. All are env-overridable.
// ============================================================================
import { ApiError } from "./api";
import { admissionGate } from "./admission";

// P2-CHG-C1: default recalibrated to the measured pool (6/process, Part 1
// §A.3). The invariant "MAX_INFLIGHT ≤ pool connections" the gate was
// originally designed under ("8 < Prisma pool 10") is restored.
const MAX_INFLIGHT = Number(process.env.CHECKOUT_ADMISSION_MAX_INFLIGHT ?? 6);
const MAX_WAITING = Number(process.env.CHECKOUT_ADMISSION_MAX_WAITING ?? 32);
const WAIT_MS = Number(process.env.CHECKOUT_ADMISSION_WAIT_MS ?? 5000);
const RETRY_AFTER_S = Number(process.env.CHECKOUT_ADMISSION_RETRY_AFTER_S ?? 2);

const gate = admissionGate("checkout", { maxInflight: MAX_INFLIGHT, maxWaiting: MAX_WAITING, waitMs: WAIT_MS });

function busyError(msWaited: number) {
  return new ApiError(
    503,
    "CHECKOUT_BUSY",
    "Checkout is at capacity right now — your cart is safe, please retry shortly",
    { retriable: true, waitedMs: msWaited, maxInflight: MAX_INFLIGHT },
    { "Retry-After": String(RETRY_AFTER_S) }
  );
}

export type Admission = { queueMs: number; release: () => void };

/** Run `fn` under admission control; returns [result, queueMs]. */
export async function withCheckoutAdmission<T>(fn: () => Promise<T>): Promise<{ result: T; queueMs: number }> {
  return gate.run(fn, busyError);
}

/** Introspection for /api/health + tests (single-process numbers). */
export function checkoutGateStats() {
  return gate.stats();
}
