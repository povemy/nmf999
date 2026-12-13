import { handle, ok } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { finintHealth, finintMetrics, type FinintHealth } from "@/lib/finint/watchdog";
import { reconciliationStatus } from "@/lib/finint/reconcile";
import type { FinintStatusData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/finint/status — the §7.1 health board + §7.2 monitoring cards.
// ----------------------------------------------------------------------------
// Every value comes from ACTUAL watchdog results (scan history + open findings
// + reconciliation posture). NO fabricated or placeholder success data (§7.2):
// a never-run check reports UNKNOWN / NOT_CONFIGURED, never green. The overall
// status can never be HEALTHY while a required reconciliation surface is
// SIMULATED / NOT CONFIGURED, or while open critical incidents exist.
//
// RBAC (§7.5): finance.integrity (superadmin + finance) — sensitive financial
// investigation data is NOT exposed to every admin role by default.
// ============================================================================
export const GET = handle(async () => {
  await requireCap("finance.integrity");

  const [health, metrics, recon] = await Promise.all([
    finintHealth(),
    finintMetrics(),
    reconciliationStatus(),
  ]);

  // The health model already carries reconciliationDetail — re-derive the
  // contract shape explicitly so the UI never depends on lib internals.
  const h = health as FinintHealth & {
    reconciliationDetail: ReturnType<typeof reconciliationStatus>;
  };
  const payload: FinintStatusData = {
    health: {
      overall: h.overall,
      ledger: h.ledger,
      business: h.business,
      reconciliation: h.reconciliation,
      watchdog: h.watchdog,
      openCritical: h.openCritical,
      openFindings: h.openFindings,
      lastScanAt: h.lastScanAt,
      lastScanStatus: h.lastScanStatus,
      scanIntervalMs: h.scanIntervalMs,
      reasons: h.reasons,
      reconciliationDetail: {
        payments: recon.payments,
        fees: recon.fees,
        refunds: recon.refunds,
        payouts: recon.payouts,
        settlement: recon.settlement,
        realPspActive: recon.realPspActive,
        payoutMode: recon.payoutMode,
      },
      containment: h.containment,
    },
    metrics,
  };
  return ok(payload);
});
