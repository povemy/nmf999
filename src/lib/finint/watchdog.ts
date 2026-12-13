/**
 * finint/watchdog.ts — FINANCIAL INTEGRITY WATCHDOG ORCHESTRATOR (Phase 4).
 * ----------------------------------------------------------------------------
 * Schedules + executes the three verification pillars, records findings as
 * deduped investigation incidents, computes the honest financial-integrity
 * health model and applies the (restricted) containment policy.
 *
 * Trigger model:
 *   • Scheduled — the /api/cron/finint-watch rail (expiry-scheduler service).
 *   • Manual    — POST /api/admin/finint/scan (cap finance.integrity).
 *   • Event     — finintPostCommitHook(): cheap targeted checks after key
 *                 money events (payment captured, refund processed, payout
 *                 approved, wallet adjusted) — coordinated to run AFTER the
 *                 business transaction commits, so they never race uncommitted
 *                 data, and best-effort (never breaks the parent flow).
 *
 * Health honesty rules (project spec §7.1/§14):
 *   • An errored check is NEVER a pass — it degrades the pillar.
 *   • No completed scan yet → pillar UNKNOWN, overall never HEALTHY.
 *   • Scan older than 3× the configured interval → SCAN_OVERDUE.
 *   • Reconciliation against the sandbox mock PSP → SIMULATED, and the
 *     overall status can never be HEALTHY while any required reconciliation
 *     surface is SIMULATED / NOT CONFIGURED.
 *   • Open critical findings → overall CRITICAL.
 */
import { db } from "@/lib/db";
import { runVerificationChecks, type CheckOutcome, type FinFindingDraft, type FinSeverity } from "./verify";
import { runReconciliationChecks, reconciliationStatus, type ReconciliationStatus } from "./reconcile";
import { autoContainForFinding, escalateOverdueContainments } from "./containment";

/* ------------------------------------------------------------ settings */

export const FININT_ENABLED_KEY = "finint.enabled";
export const FININT_SCAN_INTERVAL_KEY = "finint.scan_interval_ms";
export const FININT_AUTO_CONTAINMENT_KEY = "finint.auto_containment";
export const DEFAULT_SCAN_INTERVAL_MS = 5 * 60_000;

async function readSetting<T>(key: string, fallback: T): Promise<T> {
  try {
    const row = await db.setting.findUnique({ where: { key } });
    if (!row?.valueJson) return fallback;
    const parsed = JSON.parse(row.valueJson);
    return (parsed ?? fallback) as T;
  } catch {
    return fallback;
  }
}

export async function watchdogConfig() {
  const [enabled, intervalMs, autoContainment] = await Promise.all([
    readSetting<boolean>(FININT_ENABLED_KEY, true),
    readSetting<number>(FININT_SCAN_INTERVAL_KEY, DEFAULT_SCAN_INTERVAL_MS),
    readSetting<boolean>(FININT_AUTO_CONTAINMENT_KEY, true),
  ]);
  return {
    enabled,
    intervalMs: Number.isFinite(intervalMs) ? Math.min(3_600_000, Math.max(60_000, Math.floor(intervalMs))) : DEFAULT_SCAN_INTERVAL_MS,
    autoContainment,
  };
}

/* -------------------------------------------------------- single-flight */

const g = globalThis as unknown as { __finintScanInFlight?: Promise<ScanResult> | null };

/** A crashed/killed scan older than this is marked failed by the next run. */
const STALE_RUNNING_SCAN_MS = 15 * 60_000;

export interface ScanResult {
  scanId: string;
  skipped?: string;
  outcomes: CheckOutcome[];
  findingsNew: number;
  findingsOpen: number;
  containmentsCreated: number;
  escalated: number;
  durationMs: number;
  degraded: boolean;
}

/** Mark stale running scans failed (a crashed watchdog must not show green
 *  from an old scan). */
async function failStaleScans(): Promise<void> {
  await db.finScan.updateMany({
    where: { status: "running", startedAt: { lt: new Date(Date.now() - STALE_RUNNING_SCAN_MS) } },
    data: { status: "failed", completedAt: new Date(), errorsJson: JSON.stringify([{ error: "scan stale — process died or timed out; marked failed by the next run" }]) },
  });
}

export interface ScanOptions {
  trigger?: "scheduled" | "manual" | "event";
  scope?: "full" | "ledger" | "business" | "reconciliation";
  /** Event-triggered scans only: the coalesced event kinds that fired this
   *  scan (recorded into resultJson for the audit trail). */
  events?: { kind: string; count: number }[];
}

/** Run a full watchdog scan. Single-flight per process AND per database
 *  (a second scan while one is running returns a skip result). */
export function runWatchdogScan(opts?: ScanOptions): Promise<ScanResult> {
  if (g.__finintScanInFlight) return g.__finintScanInFlight;
  const p = runWatchdogScanInner(opts).finally(() => {
    g.__finintScanInFlight = null;
  });
  g.__finintScanInFlight = p;
  return p;
}

async function runWatchdogScanInner(opts?: ScanOptions): Promise<ScanResult> {
  const t0 = Date.now();
  const trigger = opts?.trigger ?? "scheduled";
  const scope = opts?.scope ?? "full";

  await failStaleScans();

  // Database-level single-flight: refuse when a scan is genuinely running.
  const live = await db.finScan.findFirst({ where: { status: "running", startedAt: { gte: new Date(Date.now() - STALE_RUNNING_SCAN_MS) } } });
  if (live) {
    return {
      scanId: live.id,
      skipped: `scan ${live.id} already running (started ${live.startedAt.toISOString()})`,
      outcomes: [],
      findingsNew: 0,
      findingsOpen: 0,
      containmentsCreated: 0,
      escalated: 0,
      durationMs: 0,
      degraded: false,
    };
  }

  const scan = await db.finScan.create({ data: { trigger, scope, status: "running" } });

  try {
    const [verifyOutcomes, reconOutcomes] = await Promise.all([
      scope === "reconciliation" ? Promise.resolve([]) : runVerificationChecks(scope === "ledger" ? { pillar: "ledger" } : scope === "business" ? { pillar: "business" } : undefined),
      scope === "ledger" || scope === "business" ? Promise.resolve([]) : runReconciliationChecks(),
    ]);
    const outcomes = [...verifyOutcomes, ...reconOutcomes];

    // ---- Record findings (dedup by code+subject while open).
    const cfg = await watchdogConfig();
    let findingsNew = 0;
    let containmentsCreated = 0;
    const seenKeys = new Set<string>();

    for (const outcome of outcomes) {
      for (const draft of outcome.findings) {
        const key = `${draft.code}|${draft.subjectType}|${draft.subjectId}`;
        seenKeys.add(key);
        const existing = await db.finFinding.findFirst({
          where: { code: draft.code, subjectType: draft.subjectType, subjectId: draft.subjectId, status: { in: ["open", "escalated"] } },
        });
        if (existing) {
          // Evidence stays a FLAT {first, latest} document: every re-sighting
          // re-wraps only the ORIGINAL first evidence + the fresh one. (The
          // first draft re-parsed the stored document as `first`, so each
          // sighting nested it one level deeper — exponential growth, caught
          // live in the Financial Integrity Center during browser
          // verification: "seen 6×" carried a 7-deep first.first.first… tree.)
          const prior = safeParse(existing.evidenceJson);
          const firstEvidence =
            prior && typeof prior === "object" && !Array.isArray(prior) && "first" in (prior as Record<string, unknown>)
              ? (prior as Record<string, unknown>).first
              : prior;
          await db.finFinding.update({
            where: { id: existing.id },
            data: {
              scanId: scan.id,
              lastSeenAt: new Date(),
              occurrenceCount: { increment: 1 },
              // Severity may RISE, never silently fall, while open.
              severity: (SEVERITY_RANK[draft.severity] ?? 0) > (SEVERITY_RANK[existing.severity] ?? 0) ? draft.severity : undefined,
              evidenceJson: JSON.stringify({ first: firstEvidence ?? prior, latest: draft.evidence }),
            },
          });
          if ((SEVERITY_RANK[draft.severity] ?? 0) >= (SEVERITY_RANK["high"] ?? 3)) {
            const res = await autoContainForFinding({ ...draft, id: existing.id }, { enabled: cfg.autoContainment });
            if (res.contained) containmentsCreated++;
          }
        } else {
          const created = await db.finFinding.create({
            data: {
              scanId: scan.id,
              code: draft.code,
              severity: draft.severity,
              pillar: draft.pillar,
              title: draft.title.slice(0, 300),
              subjectType: draft.subjectType,
              subjectId: draft.subjectId,
              subjectLabel: draft.subjectLabel ?? null,
              expectedMinor: draft.expectedMinor ?? null,
              actualMinor: draft.actualMinor ?? null,
              amountAtRiskMinor: draft.amountAtRiskMinor ?? null,
              evidenceJson: JSON.stringify({ first: draft.evidence }),
            },
          });
          findingsNew++;
          if ((SEVERITY_RANK[draft.severity] ?? 0) >= (SEVERITY_RANK["high"] ?? 3)) {
            const res = await autoContainForFinding({ ...draft, id: created.id }, { enabled: cfg.autoContainment });
            if (res.contained) containmentsCreated++;
          }
        }
      }
    }

    // ---- Auto-resolve ONLY the self-healing low-severity cache staleness.
    const staleNotSeen = await db.finFinding.findMany({
      where: { status: "open", code: "WALLET_CACHE_MATURITY_STALE" },
      take: 200,
    });
    for (const f of staleNotSeen) {
      if (!seenKeys.has(`${f.code}|${f.subjectType}|${f.subjectId}`)) {
        await db.finFinding
          .update({
            where: { id: f.id },
            data: { status: "resolved", resolvedAt: new Date(), resolvedBy: "watchdog:self-heal", resolutionNote: "Cache staleness self-healed (hold matured; next cache write agrees with the ledger)" },
          })
          .catch(() => undefined);
      }
    }

    // ---- Escalate overdue containments (never auto-release).
    const escalated = await escalateOverdueContainments();

    // ---- Persist scan summary.
    const openCount = await db.finFinding.count({ where: { status: { in: ["open", "escalated"] } } });
    const errored = outcomes.filter((o) => o.errored);
    await db.finScan.update({
      where: { id: scan.id },
      data: {
        status: "completed",
        completedAt: new Date(),
        durationMs: Date.now() - t0,
        findingsOpen: openCount,
        findingsNew,
        resultJson: JSON.stringify({
          checks: outcomes.map((o) => ({ check: o.check, pillar: o.pillar, findings: o.findings.length, examined: o.examined, errored: !!o.errored, durationMs: o.durationMs })),
          containmentsCreated,
          escalated: escalated.length,
          ...(opts?.events && opts.events.length > 0 ? { triggeredEvents: opts.events } : {}),
        }),
        errorsJson: errored.length > 0 ? JSON.stringify(errored.map((o) => ({ check: o.check, error: o.error }))) : null,
      },
    });

    return {
      scanId: scan.id,
      outcomes,
      findingsNew,
      findingsOpen: openCount,
      containmentsCreated,
      escalated: escalated.length,
      durationMs: Date.now() - t0,
      degraded: errored.length > 0,
    };
  } catch (e) {
    await db.finScan
      .update({
        where: { id: scan.id },
        data: {
          status: "failed",
          completedAt: new Date(),
          durationMs: Date.now() - t0,
          errorsJson: JSON.stringify([{ error: e instanceof Error ? e.message.slice(0, 300) : String(e) }]),
        },
      })
      .catch(() => undefined);
    throw e;
  }
}

const SEVERITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, critical: 4 };

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return { unparsed: json.slice(0, 200) };
  }
}

/* ------------------------------------------------------ health model */

export type PillarStatus =
  | "HEALTHY"
  | "WARNING"
  | "CRITICAL"
  | "DEGRADED"
  | "UNKNOWN"
  | "SCAN_OVERDUE"
  | "NOT_CONFIGURED"
  | "SIMULATED";

export interface FinintHealth {
  overall: PillarStatus;
  ledger: PillarStatus;
  business: PillarStatus;
  /** Reconciliation PILLAR status (honest mode-aware label). */
  reconciliation: PillarStatus;
  watchdog: PillarStatus;
  openCritical: number;
  openFindings: number;
  lastScanAt: string | null;
  lastScanStatus: string | null;
  scanIntervalMs: number;
  reasons: string[];
  /** Detailed per-surface reconciliation posture (payments/fees/refunds/…). */
  reconciliationDetail: ReconciliationStatus;
  containment: { activeCount: number; overdueCount: number; globalPause: boolean };
}

/** Compute the honest health model from actual scan history + open findings.
 *  NEVER derives health from /api/health or the application's own green
 *  status — only from the watchdog's own recorded results.
 *
 *  Pillar recency is SCOPE-AWARE: the last completed scan whose scope
 *  covered the pillar (full | <pillar>) provides that pillar's evidence — a
 *  business-only event scan never falsely proves the ledger pillar (and
 *  vice versa). Open findings drive severity: any CRITICAL open finding on a
 *  pillar → CRITICAL; otherwise any open finding → WARNING. */
export async function finintHealth(): Promise<FinintHealth> {
  const cfg = await watchdogConfig();
  const [lastCompleted, lastLedgerScan, lastBusinessScan, lastScheduledScan, openByPillarSeverity, containment] = await Promise.all([
    db.finScan.findFirst({ where: { status: "completed" }, orderBy: { startedAt: "desc" } }),
    db.finScan.findFirst({ where: { status: "completed", scope: { in: ["full", "ledger"] } }, orderBy: { startedAt: "desc" } }),
    db.finScan.findFirst({ where: { status: "completed", scope: { in: ["full", "business"] } }, orderBy: { startedAt: "desc" } }),
    // Scheduled-rail liveness probe: the cron rail (not an admin, not an
    // event burst) must have completed a scan — a dead scheduler is a
    // watchdog operational fault even if event scans keep firing.
    db.finScan.findFirst({ where: { status: "completed", trigger: "scheduled" }, orderBy: { startedAt: "desc" } }),
    db.finFinding.groupBy({ by: ["pillar", "severity"], where: { status: { in: ["open", "escalated"] } }, _count: true }),
    (async () => {
      const [active, overdue] = await Promise.all([
        db.finContainment.count({ where: { status: "active" } }),
        db.finContainment.count({ where: { status: "active", reviewDueAt: { lt: new Date() } } }),
      ]);
      const pause = await db.finContainment.findFirst({ where: { scopeType: "global_payouts", status: "active" } });
      return { activeCount: active, overdueCount: overdue, globalPause: pause != null };
    })(),
  ]);
  const recon = await reconciliationStatus();

  const openFor = (pillar: string, severity?: string): number =>
    openByPillarSeverity
      .filter((g) => g.pillar === pillar && (severity == null || g.severity === severity))
      .reduce((sum, g) => sum + g._count, 0);
  const openCritical = openFor("ledger", "critical") + openFor("business", "critical") + openFor("reconciliation", "critical");
  const openFindings = openFor("ledger") + openFor("business") + openFor("reconciliation");

  const reasons: string[] = [];
  const scanAge = lastCompleted ? Date.now() - lastCompleted.startedAt.getTime() : null;
  const scanOverdue = scanAge != null && scanAge > 3 * cfg.intervalMs;

  const pillarFromScan = (scan: typeof lastLedgerScan, pillar: "ledger" | "business"): PillarStatus => {
    if (!scan) return "UNKNOWN";
    const result = safeParse(scan.resultJson ?? "{}") as { checks?: { check: string; pillar: string; findings: number; errored: boolean }[] };
    const checks = (result.checks ?? []).filter((c) => c.pillar === pillar);
    if (checks.length === 0) return "UNKNOWN";
    if (checks.some((c) => c.errored)) return "DEGRADED";
    return "HEALTHY";
  };

  const pillarStatus = (scan: typeof lastLedgerScan, pillar: "ledger" | "business"): PillarStatus => {
    let s = pillarFromScan(scan, pillar);
    if (s === "HEALTHY") {
      const openTotal = openFor(pillar);
      if (openFor(pillar, "critical") > 0) s = "CRITICAL";
      else if (openTotal > 0) s = "WARNING";
    }
    if (s === "HEALTHY" && scanOverdue) s = "SCAN_OVERDUE";
    return s;
  };

  const ledger = pillarStatus(lastLedgerScan, "ledger");
  const business = pillarStatus(lastBusinessScan, "business");
  if (scanOverdue) {
    reasons.push(`Last successful scan is ${Math.round((scanAge ?? 0) / 60000)} min old (interval ${Math.round(cfg.intervalMs / 60000)} min).`);
  }

  // Reconciliation: honest mode-based status — never a pass on mock evidence.
  const reconOpen = openFor("reconciliation");
  let reconciliation: PillarStatus = "HEALTHY";
  if (reconOpen > 0) reconciliation = "CRITICAL";
  else if (recon.payments === "SIMULATED" || recon.refunds === "SIMULATED" || recon.payouts === "SIMULATED") reconciliation = "SIMULATED";
  if (recon.fees === "NOT_CONFIGURED" || recon.settlement === "NOT_CONFIGURED") {
    reasons.push("PSP fee authenticity and settlement-report reconciliation are NOT CONFIGURED (require the real PSP contract / settlement files).");
    if (reconciliation === "HEALTHY") reconciliation = "NOT_CONFIGURED";
  }

  // Watchdog operational health.
  let watchdog: PillarStatus = "HEALTHY";
  if (!lastCompleted) {
    watchdog = "UNKNOWN";
    reasons.push("The watchdog has not completed a scan yet.");
  } else if (scanOverdue) {
    watchdog = "SCAN_OVERDUE";
  } else if (lastCompleted.errorsJson) {
    watchdog = "DEGRADED";
    reasons.push("The last scan recorded check errors — those checks are NOT passes.");
  }
  // Scheduled-rail liveness: event/manual scans prove the engine works, but
  // a silent cron rail means unattended verification is NOT happening.
  if (watchdog === "HEALTHY" && (!lastScheduledScan || Date.now() - lastScheduledScan.startedAt.getTime() > 3 * cfg.intervalMs)) {
    watchdog = "DEGRADED";
    reasons.push("The scheduled scan rail has not completed a scan recently — only event/manual scans are running (the cron scheduler may be down).");
  }
  if (!cfg.enabled) {
    watchdog = "NOT_CONFIGURED";
    reasons.push("Watchdog scheduling is disabled (finint.enabled=false).");
  }

  // Overall: worst-of with honest labels; a green ledger alone is never enough.
  let overall: PillarStatus = "HEALTHY";
  const order: PillarStatus[] = ["HEALTHY", "SIMULATED", "NOT_CONFIGURED", "UNKNOWN", "SCAN_OVERDUE", "WARNING", "DEGRADED", "CRITICAL"];
  const rank = (s: PillarStatus) => order.indexOf(s);
  for (const s of [ledger, business, reconciliation, watchdog]) {
    if (rank(s) > rank(overall)) overall = s;
  }
  if (openCritical > 0) {
    overall = "CRITICAL";
    reasons.push(`${openCritical} open critical financial incident(s).`);
  }
  if (containment.globalPause) {
    overall = "CRITICAL";
    reasons.push("A GLOBAL payout pause is active (system-wide integrity incident).");
  }
  if (recon.realPspActive === false && overall === "HEALTHY") {
    // Cannot be fully healthy while provider verification is simulated only.
    overall = "SIMULATED";
    reasons.push("External reconciliation is SIMULATED (sandbox mock PSP) — not a production verification pass.");
  }

  return {
    overall,
    ledger,
    business,
    reconciliation,
    watchdog,
    openCritical,
    openFindings,
    lastScanAt: lastCompleted?.startedAt.toISOString() ?? null,
    lastScanStatus: lastCompleted?.status ?? null,
    scanIntervalMs: cfg.intervalMs,
    reasons,
    reconciliationDetail: recon,
    containment,
  };
}

/* ------------------------------------------------- event-triggered hooks */

export type FinintEventKind = "payment_captured" | "refund_processed" | "payout_approved" | "payout_paid" | "wallet_adjusted" | "psp_charge" | "shipment_booked" | "settlement_matured";

export interface FinintEvent {
  kind: FinintEventKind;
  /** Subject references (any subset — used for the scan's audit record). */
  orderId?: string;
  refundId?: string;
  payoutId?: string;
  walletId?: string;
}

/** Debounce window: bursts (payment storms, payout batches, refund sweeps)
 *  collapse into ONE targeted scan scheduled this far out. */
const EVENT_DEBOUNCE_MS = 20_000;
/** Hard floor between two event-triggered scan STARTS — sustained event
 *  storms can never push the watchdog past this cadence (spec §11: no
 *  full-DB sweeps every few seconds). */
const EVENT_MIN_GAP_MS = 60_000;
/** Pending-event ring cap (memory bound under storms). */
const EVENT_MAX_PENDING = 200;

const gEvt = globalThis as unknown as {
  __finintPendingEvents?: FinintEvent[];
  __finintEventTimer?: ReturnType<typeof setTimeout> | null;
  __finintLastEventScanAt?: number;
};

/**
 * Event-triggered verification (spec §6) — LIGHTWEIGHT post-commit tripwire.
 *
 * The previous draft ran the FULL verification suite synchronously inside
 * every money event (payment captured, refund processed, payout approved…):
 * 17 aggregate SQL queries on the request path, per event. This version does
 * ZERO database work in the money flow:
 *
 *   1. Append the event to a bounded in-process pending list (pure memory).
 *   2. If no scan is scheduled, schedule ONE debounced background scan
 *      (≥ EVENT_DEBOUNCE_MS out, and ≥ EVENT_MIN_GAP_MS after the last
 *      event-scan start).
 *   3. When the timer fires, the coalesced event kinds are handed to
 *      runWatchdogScan({ trigger: "event" }) — the SAME single-flight,
 *      DB-guarded, dedup-path scan the scheduler uses, with the triggering
 *      events recorded into the scan's resultJson for the audit trail.
 *
 * Synchronous, never throws, never awaits: the parent money transaction has
 * already committed, and the watchdog failure modes (skip, error, crash)
 * can never break the parent flow (spec §11 isolation).
 */
export function finintPostCommitHook(event: FinintEvent): void {
  try {
    gEvt.__finintPendingEvents = [...(gEvt.__finintPendingEvents ?? []), event].slice(-EVENT_MAX_PENDING);
    if (gEvt.__finintEventTimer != null) return; // a scan is already scheduled — this event joins the batch

    const waitMs = Math.max(
      EVENT_DEBOUNCE_MS,
      EVENT_MIN_GAP_MS - (Date.now() - (gEvt.__finintLastEventScanAt ?? 0))
    );
    const timer = setTimeout(() => {
      gEvt.__finintEventTimer = null;
      const events = gEvt.__finintPendingEvents ?? [];
      gEvt.__finintPendingEvents = [];
      if (events.length === 0) return;
      gEvt.__finintLastEventScanAt = Date.now();
      const byKind = new Map<string, number>();
      for (const e of events) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
      void runWatchdogScan({
        trigger: "event",
        scope: "full",
        events: [...byKind.entries()].map(([kind, count]) => ({ kind, count })),
      }).catch(() => undefined);
    }, waitMs);
    // Never let a pending debounce timer hold the process open on shutdown.
    (timer as unknown as { unref?: () => void }).unref?.();
    gEvt.__finintEventTimer = timer;
  } catch {
    /* best-effort by contract — the tripwire must never break a money flow */
  }
}

/* --------------------------------------------------------- admin stats */

/** Aggregate metrics for the Financial Integrity Center monitoring cards. */
export async function finintMetrics() {
  const [txnCount, balancedLastScan, wallets, openBySeverity, recentScans, findings30d, containments30d] = await Promise.all([
    db.ledgerTransaction.count(),
    db.finScan.findFirst({ where: { status: "completed" }, orderBy: { startedAt: "desc" } }),
    db.wallet.count(),
    db.finFinding.groupBy({ by: ["severity"], where: { status: { in: ["open", "escalated"] } }, _count: true }),
    db.finScan.count({ where: { startedAt: { gte: new Date(Date.now() - 7 * 86_400_000) } } }),
    db.finFinding.count({ where: { firstSeenAt: { gte: new Date(Date.now() - 30 * 86_400_000) } } }),
    db.finContainment.count({ where: { createdAt: { gte: new Date(Date.now() - 30 * 86_400_000) } } }),
  ]);
  const lastResult = balancedLastScan ? (safeParse(balancedLastScan.resultJson ?? "{}") as { checks?: { check: string; findings: number; errored: boolean }[] }) : {};
  const checks = lastResult.checks ?? [];
  return {
    ledgerTxnCount: txnCount,
    lastScanChecks: checks.length,
    lastScanErrored: checks.filter((c) => c.errored).length,
    lastScanAt: balancedLastScan?.startedAt.toISOString() ?? null,
    walletsMonitored: wallets,
    openBySeverity: Object.fromEntries(openBySeverity.map((s) => [s.severity, s._count])) as Record<string, number>,
    scansLast7d: recentScans,
    findingsLast30d: findings30d,
    containmentsLast30d: containments30d,
  };
}

/** Type re-exports for routes. */
export type { FinSeverity, CheckOutcome };
