import { NextRequest } from "next/server";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { FinintScanRow } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

/** Parse a FinScan.resultJson summary (never throws — an unparsable row shows
 *  as zero checks, which the UI renders as an unknown-outcome scan). */
function parseSummary(json: string | null): { checks: { check: string; pillar: string; findings: number; errored: boolean }[] } {
  try {
    const parsed = JSON.parse(json ?? "{}") as { checks?: { check?: unknown; pillar?: unknown; findings?: unknown; errored?: unknown }[] };
    const checks = (parsed.checks ?? []).map((c) => ({
      check: typeof c.check === "string" ? c.check : "?",
      pillar: typeof c.pillar === "string" ? c.pillar : "?",
      findings: Number(c.findings ?? 0),
      errored: c.errored === true,
    }));
    return { checks };
  } catch {
    return { checks: [] };
  }
}

// ============================================================================
// GET /api/admin/finint/scans — §6 "each run must have a unique ID, start
// time, completion time, status, scan scope and result summary".
// ----------------------------------------------------------------------------
// The scan history the health model derives recency from. Failed scans are
// FIRST-CLASS rows (a crashed watchdog must not keep showing green from an
// old scan) — status filter accepts completed | failed | running | all
// (default all, newest first).
// RBAC (§7.5): finance.integrity.
// ============================================================================
export const GET = handle(async (req: NextRequest) => {
  await requireCap("finance.integrity");
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);
  const status = url.searchParams.get("status") ?? "all";

  const where = status === "all" ? {} : { status };

  const [rows, total] = await Promise.all([
    db.finScan.findMany({
      where,
      orderBy: { startedAt: "desc" },
      skip,
      take,
    }),
    db.finScan.count({ where }),
  ]);

  const data: FinintScanRow[] = rows.map((s) => {
    const summary = parseSummary(s.resultJson);
    const errors = s.errorsJson ? (JSON.parse(s.errorsJson) as { check?: string; error?: string }[]) : null;
    return {
      id: s.id,
      trigger: s.trigger,
      scope: s.scope,
      status: s.status,
      startedAt: s.startedAt.toISOString(),
      completedAt: s.completedAt ? s.completedAt.toISOString() : null,
      durationMs: s.durationMs,
      findingsOpen: s.findingsOpen,
      findingsNew: s.findingsNew,
      checks: summary.checks.map((c) => ({ check: c.check, pillar: c.pillar, findings: c.findings, errored: !!c.errored })),
      errors,
    };
  });
  return okPaged(data, { page, size, total });
});
