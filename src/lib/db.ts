import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  /** Identity marker for the instance built by THIS filtered-logger version —
   *  a Turbopack hot reload re-evaluates db.ts while globalForPrisma.prisma
   *  still holds an instance constructed by the PREVIOUS version (string log
   *  config, unfiltered). The skew guard below swaps it out. */
  __nomofeeFilteredPrisma: PrismaClient | undefined
}

// ============================================================================
// PRISMA LOG FILTER (2026-12-30, "terminal floods with prisma:error on every
// sweep tick"): the cron rails (fulfilment-watch, auto-cancel, …) record
// SellerPerformanceEvent rows where the UNIQUE(orderId, type) constraint IS
// the idempotency mechanism — a re-sweep of an already-recorded violation
// fails the INSERT and the route's own catch treats it as "already recorded".
// With plain `log: ['error', 'warn']` Prisma's client-level printer fires
// BEFORE that catch, so a healthy deployment printing hundreds of
// "prisma:error … Unique constraint failed on the fields: (`orderId`,`type`)"
// lines per sweep minute — burying real errors (observed on every host of
// this repo: z.ai sandbox, Mac dev, and the shared-DB original deployment).
//
// Fix: emit 'error'/'warn' as EVENTS and re-print them here, skipping exactly
// ONE documented-benign shape — P2002 whose meta names SellerPerformanceEvent.
// Every other error/warning keeps printing exactly as before. The routes'
// existing catch semantics are untouched; only the console noise changes.
// ============================================================================
type PrismaLogEvent = { timestamp: Date; message: string; target?: unknown }

/** True ONLY for the documented idempotent-dedupe violation (see above).
 *  Payload reality (probed 2026-12-30): the log event carries ONLY
 *  {timestamp, message, target} — the target exposes NO code/meta
 *  (Object.keys → indices of an opaque array), so the error code is NOT
 *  available to a log subscriber. The MESSAGE is the discriminator: it
 *  names the failing invocation and the exact violated constraint. Matching
 *  BOTH halves (model invocation + the orderId/type unique) is narrow by
 *  construction — a P2002 on any other model, or on any other fields of
 *  this model, still prints. */
function isExpectedSellerEventDedupe(e: PrismaLogEvent): boolean {
  const msg = String(e.message ?? '')
  return /sellerPerformanceEvent\.create\(\)/i.test(msg) && /Unique constraint failed on the fields: \(`orderId`,`type`\)/.test(msg)
}

/** Construct the client with event-emitting 'error'/'warn' levels and attach
 *  the filtered re-printer while the instance still carries the literal
 *  event-log type (the union with the reused global widens $on to `never` —
 *  the factory keeps the subscription inside the literal-typed scope). */
function createPrismaClient(): PrismaClient {
  const client = new PrismaClient({
    log: [
      { emit: 'event', level: 'error' },
      { emit: 'event', level: 'warn' },
    ],
  })
  client.$on('error', (e) => {
    if (isExpectedSellerEventDedupe(e as unknown as PrismaLogEvent)) return // swallowed by the routes' documented catch
    console.error(`prisma:error ${e.message}`)
  })
  client.$on('warn', (e) => console.warn(`prisma:warn ${e.message}`))
  return client
}

// HOT-RELOAD SKEW GUARD (2026-12-30): when the reused global was created by
// an older db.ts (no identity match), disconnect it and rebuild with the
// filtered logger — otherwise the old string-log config keeps printing the
// dedupe noise forever. Same-version reloads reuse the instance untouched
// (identity match → zero churn), and production never hits the guard at all
// (fresh process, fresh instance).
if (globalForPrisma.prisma != null && globalForPrisma.__nomofeeFilteredPrisma !== globalForPrisma.prisma) {
  const stale = globalForPrisma.prisma
  globalForPrisma.prisma = undefined
  void stale.$disconnect().catch(() => {})
}

const base = globalForPrisma.prisma ?? createPrismaClient()

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = base
  globalForPrisma.__nomofeeFilteredPrisma = base
}

// ============================================================================
// P2.3-7 (monitoring honesty — Phase 2.3 audit "dead metrics code"):
// lib/metrics.ts was DESIGNED to receive Prisma-observed op durations through
// globalThis.__ltRecordDb (self-registered by lib/metrics.ts at load), but
// this hook was never wired — /api/metrics `db.aggregates` + `slowRing` were
// permanently empty. This $extends query hook completes that designed
// integration: it times every model operation and forwards (model, operation,
// ms) to the registry, which attributes them to the current route via the
// AsyncLocalStorage scope opened by handle() in lib/api.ts.
//
// SAFETY RULES (this is the hottest file in the app):
//  - NEVER statically import lib/metrics.ts here: db.ts is reachable from the
//    browser bundle through lib/campaigns.ts (pre-existing app quirk), while
//    metrics.ts is server-only (fs + async_hooks). The globalThis optional
//    call keeps the browser bundle free of server imports; in Turbopack dev
//    (per-realm globalThis) the call simply no-ops in realms where the
//    registry has not registered itself.
//  - The hook can NEVER fail a query: it only times the call and the record
//    path is wrapped in try/catch; the query result/error path is untouched.
//  - $extends preserves $metrics/$transaction/$queryRaw and every model
//    delegate (verified 2026-11-06 against Prisma 6 client), so /api/metrics
//    Prisma pool telemetry and all existing call sites keep working.
// ============================================================================
// TYPE NOTE: the $extends result is deliberately re-typed as the plain
// PrismaClient. Prisma's extension types are NOT assignable to
// Prisma.TransactionClient (the interactive-tx callback parameter used by
// ~30 existing call sites, several of them change-frozen this phase), while
// the RUNTIME object keeps every delegate plus $metrics/$transaction/
// $queryRaw and passes all queries through the timing hook above. The cast
// is type-level only — no behavior difference.
const extended = base.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const t0 = performance.now()
        try {
          return await query(args)
        } finally {
          try {
            if (model) {
              ;(globalThis as { __ltRecordDb?: (model: string, operation: string, ms: number) => void })
                .__ltRecordDb?.(model, operation, performance.now() - t0)
            }
          } catch {
            /* metrics must never break a query */
          }
        }
      },
    },
  },
})

export const db: PrismaClient = extended as unknown as PrismaClient
