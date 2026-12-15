// ============================================================================
// ADMISSION CONTROL PRIMITIVE (Part 2 / P2-CHG-C1) — the bounded FIFO
// semaphore EXTRACTED from lib/checkout-gate.ts so multiple request classes
// can share ONE implementation instead of growing competing copies.
// ----------------------------------------------------------------------------
// Behaviour is IDENTICAL to the proven checkout gate (unchanged since the
// production-readiness remediation F2 — see checkout-gate.ts for the measured
// history: at 40 concurrent checkouts, 17/40 died as raw 500s before this
// pattern existed):
//   • fast path when inflight < max AND no waiters;
//   • bounded FIFO waiting queue — slots are TRANSFERRED to the next waiter
//     on release (no stealing);
//   • queue full → immediate shed; wait budget exhausted → shed after
//     `waitedMs`;
//   • the shed error is built by the CALLER (each class keeps its own code,
//     message and Retry-After contract).
//
// Budget ARITHMETIC (the reason this exists in Part 2): the shared Supavisor
// session pool is 6 connections per process (Part 1 §A.3, measured). Every
// admitted request class below maps to database transactions that each HOLD
// one pool connection for the transaction duration. Independent per-class
// budgets (checkout / payment-webhook / shipping-booking) keep the SUM of
// worst-case concurrent transactions near the pool instead of letting any
// single class monopolise it:
//   checkout 6 (= pool) + payment-webhook 2 + easyparcel-booking 2
//   → worst-case simultaneous burst still exceeds 6 across classes, but each
//     class's queue absorbs its own excess WITHOUT holding a connection, and
//     pool acquisition waits stay bounded. All budgets are env-overridable.
//
// SCOPE (do not remove): SINGLE-PROCESS, like every limiter/gate in this
// codebase (documented 1×1 topology). Multi-instance deployments need shared
// admission control (DB advisory lock / Redis) BEFORE horizontal scaling.
// ============================================================================
import type { ApiError } from "./api";

export type AdmissionConfig = {
  /** Max concurrently EXECUTING requests for this class. */
  maxInflight: number;
  /** Max requests WAITING for a slot (bounded memory — excess shed). */
  maxWaiting: number;
  /** How long a queued request may wait before it is shed. */
  waitMs: number;
};

type Waiter = { resolve: () => void; reject: (e: ApiError) => void; enqueuedAt: number };

export type Admission = { queueMs: number; release: () => void };

export type AdmissionGate = {
  acquire: (busy: (msWaited: number) => ApiError) => Promise<Admission>;
  run: <T>(fn: () => Promise<T>, busy: (msWaited: number) => ApiError) => Promise<{ result: T; queueMs: number }>;
  stats: () => { inflight: number; waiting: number; maxInflight: number; maxWaiting: number; waitMs: number };
};

const g = globalThis as unknown as {
  __admissionGates?: Map<string, { inflight: number; waiters: Waiter[] }>;
};
const registry = g.__admissionGates ?? (g.__admissionGates = new Map());

/** Build (or reuse, per name) one process-wide bounded admission gate. */
export function admissionGate(name: string, cfg: AdmissionConfig): AdmissionGate {
  const state = registry.get(name) ?? { inflight: 0, waiters: [] as Waiter[] };
  registry.set(name, state);

  function release(): void {
    const next = state.waiters.shift();
    if (next) {
      next.resolve(); // slot transfer: inflight count intentionally unchanged
      return;
    }
    state.inflight = Math.max(0, state.inflight - 1);
  }

  async function acquire(busy: (msWaited: number) => ApiError): Promise<Admission> {
    const t0 = performance.now();
    // Fast path — free slot.
    if (state.inflight < cfg.maxInflight && state.waiters.length === 0) {
      state.inflight++;
      return { queueMs: 0, release };
    }
    // Queue full → shed immediately (bounded memory).
    if (state.waiters.length >= cfg.maxWaiting) throw busy(0);
    // Bounded FIFO wait — slot is transferred by release(), never stolen.
    const waited = await new Promise<number>((resolve, reject) => {
      const waiter: Waiter = { enqueuedAt: t0, resolve: () => resolve(0), reject };
      state.waiters.push(waiter);
      const timer = setTimeout(() => {
        const i = state.waiters.indexOf(waiter);
        if (i >= 0) state.waiters.splice(i, 1);
        reject(busy(Math.round(performance.now() - t0)));
      }, cfg.waitMs);
      waiter.resolve = () => {
        clearTimeout(timer);
        resolve(Math.round(performance.now() - t0));
      };
    });
    return { queueMs: waited, release };
  }

  return {
    acquire,
    run: async <T>(fn: () => Promise<T>, busy: (msWaited: number) => ApiError) => {
      const adm = await acquire(busy);
      try {
        return { result: await fn(), queueMs: adm.queueMs };
      } finally {
        adm.release();
      }
    },
    stats: () => ({
      inflight: state.inflight,
      waiting: state.waiters.length,
      maxInflight: cfg.maxInflight,
      maxWaiting: cfg.maxWaiting,
      waitMs: cfg.waitMs,
    }),
  };
}
