/**
 * Admin RBAC capability matrix — single source of truth (PART 1 §1.2).
 *
 * PURE module: no Prisma / server-only imports, so the SAME matrix is usable
 * from server guards (lib/auth.ts requireCap) and client components
 * (admin-shell navigation gating) — one matrix, one behavior, UI == API.
 *
 * Phase 3 note (F-26 remediation): `reports.export` is a matrix EXTENSION —
 * the audit flagged /api/admin/export (bulk CSV of customer emails + wallet
 * balances + full ledger) as a money/PII read under bare requireAdmin, and no
 * existing cap covered bulk data export. Tier matches the data class:
 * superadmin + finance (same tier as commission.manage / payouts.manage).
 */

export const ADMIN_CAPS: Record<string, string[]> = {
  "sellers.approve": ["superadmin", "ops"],
  "sellers.suspend": ["superadmin", "ops"],
  "products.moderate": ["superadmin", "ops", "moderator"],
  "commission.manage": ["superadmin", "finance"],
  "payouts.manage": ["superadmin", "finance"],
  "refunds.manage": ["superadmin", "ops", "finance"],
  "disputes.manage": ["superadmin", "ops", "finance"],
  "settings.manage": ["superadmin"],
  "impersonate": ["superadmin"],
  "logs.view": ["superadmin", "ops", "finance"],
  /** Permanent ActivityLog wipe — superadmin only, password re-verified. */
  "logs.purge": ["superadmin"],
  "campaigns.manage": ["superadmin", "ops"],
  /** Bulk PII + money CSV export (/api/admin/export) — Phase 3 extension. */
  "reports.export": ["superadmin", "finance"],
  /** Affiliate programme operations — review/suspend affiliates, sponsor
   *  corrections (audited), commission hold/release, fraud review. */
  "affiliate.manage": ["superadmin", "ops"],
  /** Affiliate financial operations — payouts (approve/mark-paid/fail),
   *  reconciliation, financial exports. Same tier as payouts.manage. */
  "affiliate.finance": ["superadmin", "finance"],
  /** Review moderation queue (Task B1) — list + approve/reject verified-purchase
   *  product reviews. Same tier as products.moderate: this is content
   *  moderation, so the moderator role is included (no money/PII beyond the
   *  review author's own submission). */
  "reviews.moderate": ["superadmin", "ops", "moderator"],
  /** Admin Update Center — APPROVE + START production deployments, restart
   *  services via the deployment runner, acknowledge results. Viewing the
   *  center (health board, update check, changelog, progress, history) is the
   *  requireAdmin surface (every admin role incl. moderator); this cap gates
   *  ONLY the destructive actions (task §7: moderator must NOT deploy). */
  "system.update": ["superadmin", "ops"],
  /** GitHub Connection Manager ("GitHub Connection" tab in the Update
   *  Center, 2026-12-15) — test the connection, replace the PAT, switch the
   *  deployment repository/branch, activate a new connection, view the
   *  configuration change history. Moderator stays VIEW-ONLY (status +
   *  non-sensitive repo info + logs) exactly like the feature spec §6. */
  "system.github": ["superadmin", "ops"],
  /** Financial Integrity Center (finint spec §7.5): view watchdog health,
   *  findings + evidence, scan history; run manual scans; resolve/false-positive
   *  findings; assign investigations; RELEASE containments (the only operation
   *  that re-enables paused money flow, so it is deliberately as narrow as
   *  payouts.manage). Same tier as the other money caps — an ops moderator or
   *  any non-finance role gets NO financial incident access by default. */
  "finance.integrity": ["superadmin", "finance"],
  /** Media Infrastructure console (Phase 0, 2026-12-17): run provider
   *  CONNECTION TESTS against configured storage providers — signed network
   *  probes executed with server-side credentials (optionally a 1-byte
   *  PUT+DELETE probe when explicitly requested). Viewing the console is the
   *  requireAdmin surface (every admin role, read-only monitoring); this cap
   *  gates ONLY the test action. Same infra tier as system.update /
   *  system.github: it exercises live infrastructure credentials, so it is
   *  credential-grade and deliberately excludes moderator/finance. */
  "media.infra": ["superadmin", "ops"],
  /** Customer-support ticket operations (2026-12-21 hardening: the tickets
   *  mutation routes previously ran on bare requireAdmin — any admin role,
   *  including moderator, could reply/close tickets). Same ops tier as the
   *  other support-facing surfaces. */
  "support.manage": ["superadmin", "ops"],
};

export type AdminCap = keyof typeof ADMIN_CAPS;

/** Pure role check — the client mirror of the server's requireCap logic. */
export function roleHasCap(role: string, cap: AdminCap): boolean {
  const allowed = ADMIN_CAPS[cap] ?? ["superadmin"];
  return allowed.includes(role);
}

/** Pure any-of check — mirrors the server's requireAnyCap. */
export function roleHasAnyCap(role: string, ...caps: AdminCap[]): boolean {
  return caps.some((c) => roleHasCap(role, c));
}

/* ------------------------------------------------- Phase 2.1 (§5-B) */

/** Capabilities whose holders move or expose MONEY. Any admin whose role
 *  grants ONE of these must hold a CONFIRMED TOTP enrollment before exercising
 *  privileged functionality (requireAdmin enforces; MFA bootstrap routes stay
 *  reachable so a fresh privileged admin can always self-enroll). */
export const MFA_REQUIRED_CAPS: AdminCap[] = [
  "commission.manage",
  "payouts.manage",
  "refunds.manage",
  "disputes.manage",
  "affiliate.finance",
  "reports.export",
  // Production deployments restart live services — an un-enrolled privileged
  // admin must not be able to trigger one (defense in depth: superadmin/ops
  // already hold money caps and are gated by those anyway).
  "system.update",
  // Managing the deployment repository + PAT is credential-grade
  // infrastructure access — same mandatory-TOTP tier (same role set as
  // system.update, which is already gated via the money caps).
  "system.github",
  // Releasing a financial containment re-enables paused money flow — same
  // mandatory-TOTP tier as every other money-moving capability.
  "finance.integrity",
  // Storage provider connection tests exercise live infrastructure
  // credentials (signed probes) — same credential-grade TOTP tier as
  // system.update / system.github.
  "media.infra",
];

/** True when `role` holds any money-moving capability → MFA enrollment is
 *  mandatory for that role. Pure — derived from ADMIN_CAPS so the privileged
 *  set tracks the matrix as it evolves (currently superadmin / finance / ops). */
export function roleRequiresMfa(role: string): boolean {
  return roleHasAnyCap(role, ...MFA_REQUIRED_CAPS);
}
