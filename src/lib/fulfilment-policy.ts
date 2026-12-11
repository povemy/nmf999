// ============================================================================
// FULFILMENT POLICY — the working-day calendar + the missed-fulfilment
// eligibility predicate (docs/policy/fulfilment-sla-and-payment-release-policy.md
// §4, 2026-12-12 build).
// ----------------------------------------------------------------------------
// SINGLE SOURCE OF TRUTH for:
//   • the working-day calendar (Mon–Fri Asia/Kuala_Lumpur minus the
//     settings-managed national-holiday list `ops.holiday_dates`)
//   • WD+n clock math (roll-forward semantics fixed by the spec §4.0)
//   • the three Order clocks' derivations (cancelEligibleAt /
//     acknowledgementDueAt / fulfilmentDueAt)
//   • the C4b admin-cancel eligibility predicate (§5.1)
//
// CLOCK RULES (all immutable-once-written on the Order; writers may only set
// them when NULL):
//   cancelEligibleAt     = WD+N(paidAt) + graceHours          (N=deadline days)
//   acknowledgementDueAt = WD+N(paidAt)
//   fulfilmentDueAt      = WD+N(min(fulfilledAt, shippedAt))
//
// WD+N(t): if t falls on a non-working day, roll to the next working day at
// the SAME time; then advance to the Nth next working day at that same time.
// Examples (N=1): Sat 10:00 → Tue 10:00 · Fri 16:00 → Mon 16:00 ·
// Mon 10:00 → Tue 10:00.
// ============================================================================

import { getStringListSetting, getIntSetting } from "@/lib/setting-read";

export const HOLIDAY_DATES_KEY = "ops.holiday_dates";
export const DEADLINE_DAYS_KEY = "fulfilment.deadline_working_days";
export const GRACE_HOURS_KEY = "fulfilment.cancel_grace_hours";
export const WATCHDOG_STALL_DAYS_KEY = "fulfilment.watchdog_stall_days";

/** Fixed-date national Malaysian holidays (owner decision Q5, Phase 1 seed —
 * state holidays excluded; variable-date feasts must be maintained per year
 * via the settings UI). */
export const DEFAULT_NATIONAL_HOLIDAYS = [
  "2026-01-01", // New Year's Day
  "2026-05-01", // Labour Day
  "2026-06-01", // Agong's birthday (fixed nationwide date, 2026)
  "2026-08-31", // Merdeka Day
  "2026-09-16", // Malaysia Day
  "2026-12-25", // Christmas Day
  "2027-01-01",
  "2027-05-01",
  "2027-06-06",
  "2027-08-31",
  "2027-09-16",
  "2027-12-25",
];

export type FulfilmentPolicyConfig = {
  deadlineWorkingDays: number;
  cancelGraceHours: number;
  watchdogStallDays: number;
  holidayDates: string[];
};

/** Load the full config from settings (registry defaults on absent/malformed rows). */
export async function loadFulfilmentPolicyConfig(): Promise<FulfilmentPolicyConfig> {
  const [deadlineWorkingDays, cancelGraceHours, watchdogStallDays, holidayDates] = await Promise.all([
    getIntSetting(DEADLINE_DAYS_KEY, 1),
    getIntSetting(GRACE_HOURS_KEY, 48),
    getIntSetting(WATCHDOG_STALL_DAYS_KEY, 5),
    getStringListSetting(HOLIDAY_DATES_KEY, DEFAULT_NATIONAL_HOLIDAYS),
  ]);
  return { deadlineWorkingDays, cancelGraceHours, watchdogStallDays, holidayDates };
}

// ---------------------------------------------------------------------------
// Calendar math — pure functions (unit-testable, no DB).
// ---------------------------------------------------------------------------

/** Local date key "YYYY-MM-DD" for a timestamp (Asia/Kuala_Lumpur, UTC+8 fixed). */
export function dateKeyKL(d: Date): string {
  // UTC+8 has no DST and no historical offset changes in the modern era — a
  // fixed +8h shift is exact.
  return new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
}

export function isWorkingDay(d: Date, holidays: string[]): boolean {
  const kl = new Date(d.getTime() + 8 * 3600_000);
  const dow = kl.getUTCDay(); // 0 Sun … 6 Sat
  if (dow === 0 || dow === 6) return false;
  return !holidays.includes(kl.toISOString().slice(0, 10));
}

/** Next strictly-later instant that falls on a working day (same time-of-day). */
function rollToWorkingDay(t: Date, holidays: string[]): Date {
  const out = new Date(t.getTime());
  // Bounded loop: at most ~365 iterations even against a pathological holiday
  // list; realistically ≤ 3.
  for (let i = 0; i < 400 && !isWorkingDay(out, holidays); i++) {
    out.setUTCDate(out.getUTCDate() + 1);
  }
  return out;
}

/**
 * WD+n(t) — the spec §4.0 roll-forward:
 *   1. if t is a non-working day, roll FORWARD to the next working day (same
 *      time-of-day); a working-day t stays where it is;
 *   2. then advance n working days (skipping weekends/holidays).
 * WD+1(Mon 10:00) = Tue 10:00 · WD+1(Fri 16:00) = Mon 16:00 ·
 * WD+1(Sat 10:00) = Tue 10:00.
 */
export function wdPlus(t: Date, n: number, holidays: string[]): Date {
  let out = rollToWorkingDay(new Date(t.getTime()), holidays);
  let advanced = 0;
  while (advanced < Math.max(0, n)) {
    out = new Date(out.getTime() + 24 * 3600_000);
    if (isWorkingDay(out, holidays)) advanced++;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Clock derivations (pure — the callers persist them).
// ---------------------------------------------------------------------------

/** cancelEligibleAt = WD+N(paidAt) + graceHours (calendar — webhooks do not
 * respect working days; the grace exists to absorb courier latency, edge E). */
export function computeCancelEligibleAt(paidAt: Date, cfg: FulfilmentPolicyConfig): Date {
  return new Date(wdPlus(paidAt, cfg.deadlineWorkingDays, cfg.holidayDates).getTime() + cfg.cancelGraceHours * 3600_000);
}

/** acknowledgementDueAt = WD+N(paidAt) — the soft never-acknowledged clock. */
export function computeAcknowledgementDueAt(paidAt: Date, cfg: FulfilmentPolicyConfig): Date {
  return wdPlus(paidAt, cfg.deadlineWorkingDays, cfg.holidayDates);
}

/** fulfilmentDueAt = WD+N(min(fulfilledAt, shippedAt)) — the seller's public
 * commitment. min() closes the skip-Processing loophole (assertShippable
 * allows shipping straight from `paid`). */
export function computeFulfilmentDueAt(anchor: Date, cfg: FulfilmentPolicyConfig): Date {
  return wdPlus(anchor, cfg.deadlineWorkingDays, cfg.holidayDates);
}

// ---------------------------------------------------------------------------
// Eligibility predicate (C4b / §5.1) — pure function of STORED timestamps.
// ---------------------------------------------------------------------------

export type FulfilmentClocksRow = {
  status: string;
  cancelEligibleAt: Date | null;
  collectedAt: Date | null;
};

/** The statuses in which the missed-fulfilment admin path can engage. */
export const ADMIN_CANCEL_STATUSES = ["paid", "processing", "shipped"] as const;

/**
 * eligibleForAdminCancel — the C4b predicate, evaluated against the row's
 * stored clocks (never recomputed, never resettable by any seller action):
 *   now ≥ cancelEligibleAt AND collectedAt IS NULL AND status ∈ {paid,
 *   processing, shipped}. The "no open admin-path request" clause is checked
 *   separately by the route (it needs a query, not the row).
 */
export function eligibleForAdminCancel(order: FulfilmentClocksRow, now: Date): boolean {
  return (
    order.cancelEligibleAt != null &&
    now >= order.cancelEligibleAt &&
    order.collectedAt == null &&
    (ADMIN_CANCEL_STATUSES as readonly string[]).includes(order.status)
  );
}

/** The buyer-visible "seller hasn't started" nudge predicate (§4.2.1):
 * still `paid`, no fulfilment artefacts, past the acknowledgement clock. */
export function sellerStalledOnAcknowledgement(order: { status: string; fulfilledAt: Date | null; acknowledgementDueAt: Date | null }, now: Date): boolean {
  return (
    order.status === "paid" &&
    order.fulfilledAt == null &&
    order.acknowledgementDueAt != null &&
    now > order.acknowledgementDueAt
  );
}

/**
 * The late_collection ladder clock (owner decision Q2): fulfilmentDueAt + the
 * SAME grace hours as the buyer's cancel button — seller consequences and
 * buyer protection move in lockstep.
 */
export function lateCollectionDueAt(fulfilmentDueAt: Date, cfg: FulfilmentPolicyConfig): Date {
  return new Date(fulfilmentDueAt.getTime() + cfg.cancelGraceHours * 3600_000);
}
