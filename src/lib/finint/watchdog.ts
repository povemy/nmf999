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
import type { Prisma } from "@prisma/client";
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

/** Run a full watchdog scan. Single-flight per process AND per database
 *  (a second scan while one is running returns a skip result). */
export function runWatchdogScan(opts?: { trigger?: "scheduled" | "manual" | "event"; scope?: "full" | "ledger" | "business" | "reconciliation" }): Promise<ScanResult> {
  if (g.__finintScanInFlight) return g.__finintScanInFlight;
  const p = runWatchdogScanInner(opts).finally(() => {
    g.__finintScanInFlight = null;
  });
  g.__finintScanInFlight = p;
  return p;
}

async function runWatchdogScanInner(opts?: { trigger?: "scheduled" | "manual" | "event"; scope?: "full" | "ledger" | "business" | "reconciliation" }): Promise<ScanResult> {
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
          await db.finFinding.update({
            where: { id: existing.id },
            data: {
              scanId: scan.id,
              lastSeenAt: new Date(),
              occurrenceCount: { increment: 1 },
              // Severity may RISE, never silently fall, while open.
              severity: (SEVERITY_RANK[draft.severity] ?? 0) > (SEVERITY_RANK[existing.severity] ?? 0) ? draft.severity : undefined,
              evidenceJson: JSON.stringify({ first: safeParse(existing.evidenceJson), latest: draft.evidence }),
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
  reconciliation: PillarStatus;
  watchdog: PillarStatus;
  openCritical: number;
  openFindings: number;
  lastScanAt: string | null;
  lastScanStatus: string | null;
  scanIntervalMs: number;
  reasons: string[];
  reconciliation: ReconciliationStatus;
  containment: { activeCount: number; overdueCount: number; globalPause: boolean };
}

/** Compute the honest health model from actual scan history + open findings.
 *  NEVER derives health from /api/health or the application's own green
 *  status — only from the watchdog's own recorded results. */
export async function finintHealth(): Promise<FinintHealth> {
  const cfg = await watchdogConfig();
  const [lastCompleted, openFindings, openCritical, containment] = await Promise.all([
    db.finScan.findFirst({ where: { status: "completed" }, orderBy: { startedAt: "desc" } }),
    db.finFinding.count({ where: { status: { in: ["open", "escalated"] } } }),
    db.finFinding.count({ where: { status: { in: ["open", "escalated"] }, severity: "critical" } }),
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

  const reasons: string[] = [];
  const scanAge = lastCompleted ? Date.now() - lastCompleted.startedAt.getTime() : null;
  const scanOverdue = scanAge != null && scanAge > 3 * cfg.intervalMs;

  const pillarFromScan = (pillar: "ledger" | "business"): PillarStatus => {
    if (!lastCompleted) return "UNKNOWN";
    const result = safeParse(lastCompleted.resultJson ?? "{}") as { checks?: { check: string; pillar: string; findings: number; errored: boolean }[] };
    const checks = (result.checks ?? []).filter((c) => c.pillar === pillar);
    if (checks.length === 0) return "UNKNOWN";
    if (checks.some((c) => c.errored)) return "DEGRADED";
    // Open findings on this pillar (from any scan) drive the status.
    return "HEALTHY";
  };

  let ledger = pillarFromScan("ledger");
  let business = pillarFromScan("business");
  const openByPillar = await db.finFinding.groupBy({ by: ["pillar"], where: { status: { in: ["open", "escalated"] } }, _count: true });
  const ledgerOpen = openByPillar.find((p) => p.pillar === "ledger")?._count ?? 0;
  const businessOpen = openByPillar.find((p) => p.pillar === "business")?._count ?? 0;
  const reconOpen = openByPillar.find((p) => p.pillar === "reconciliation")?._count ?? 0;
  if (ledger === "HEALTHY" && ledgerOpen > 0) ledger = "CRITICAL";
  if (business === "HEALTHY" && businessOpen > 0) business = businessCriticalOpen() ? "CRITICAL" : "WARNING";
  if (scanOverdue) {
    ledger = ledger === "HEALTHY" ? "SCAN_OVERDUE" : ledger;
    business = business === "HEALTHY" ? "SCAN_OVERDUE" : business;
    reasons.push(`Last successful scan is ${Math.round((scanAge ?? 0) / 60000)} min old (interval ${Math.round(cfg.intervalMs / 60000)} min).`);
  }

  // Reconciliation: honest mode-based status — never a pass on mock evidence.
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
    reconciliation: recon,
    containment,
  };

  function businessCriticalOpen(): boolean {
    return openByPillar.find((p) => p.pillar === "business")?._count != null && businessCriticalCount > 0;
  }
  // computed once for the helper above
  var businessCriticalCount = openByPillar.find((p) => p.pillar === "business")?._count ?? 0;
}

/* ------------------------------------------------- event-triggered hooks */

export type FinintEventKind = "payment_captured" | "refund_processed" | "payout_approved" | "payout_paid" | "wallet_adjusted" | "psp_charge";

/**
 * Event-triggered verification (spec §6): cheap, targeted, post-commit.
 * Runs only the checks whose subject the event touched, then records
 * findings exactly like a scan (shared dedup path). Best-effort: NEVER
 * throws into the parent money flow.
 */
export async function finintPostCommitHook(event: { kind: FinintEventKind; orderId?: string; refundId?: string; payoutId?: string; walletId?: string }): Promise<void> {
  try {
    const cfg = await watchdogConfig();
    if (!cfg.enabled) return;
    const outcomes = await runVerificationChecks();
    const relevant = outcomes.filter((o) => o.findings.length > 0);
    // Only record findings that touch this event's subject — the scheduled
    // scan owns the full sweep; the hook is an early-warning tripwire.
    for (const outcome of relevant) {
      for (const draft of outcome.findings) {
        const touches =
          (event.orderId != null && (draft.subjectId === event.orderId || draft.evidence?.orderId === event.orderId)) ||
          (event.refundId != null && draft.subjectId === event.refundId) ||
          (event.payoutId != null && draft.subjectId === event.payoutId) ||
          (event.walletId != null && draft.subjectId === event.walletId);
        if (!touches) continue;
        const existing = await db.finFinding.findFirst({
          where: { code: draft.code, subjectType: draft.subjectType, subjectId: draft.subjectId, status: { in: ["open", "escalated"] } },
        });
        if (!existing) {
          const created = await db.finFinding.create({
            data: {
              trigger: undefined,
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
              evidenceJson: JSON.stringify({ first: draft.evidence, eventTrigger: event.kind }),
            },
          });
          if ((SEVERITY_RANK[draft.severity] ?? 0) >= SEVERITY_RANK.high) {
            await autoContainForFinding({ ...draft, id: created.id }, { enabled: cfg.autoContainment });
          }
        }
      }
    }
  } catch {
    /* best-effort by contract */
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
export type FinFindingRow = Prisma.FinFindingGetPayload<{}>;
