import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { FinintContainmentRow } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/finint/containments — the §4.2 containment register.
// ----------------------------------------------------------------------------
// Filters: status (default active — the money currently held; "all" includes
// released history), scopeType. Ordered active-first, then newest. Includes
// the review deadline (an overdue containment is escalated by the watchdog,
// never silently released) and the full release record when present.
// RBAC (§7.5): finance.integrity.
// ============================================================================
export const GET = handle(async (req: NextRequest) => {
  await requireCap("finance.integrity");
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);

  const status = url.searchParams.get("status") ?? "active";
  const scopeType = url.searchParams.get("scopeType");

  const where: Prisma.FinContainmentWhereInput = {
    ...(status === "all" ? {} : status === "active" ? { status: "active" } : { status }),
    ...(scopeType && scopeType !== "all" ? { scopeType } : {}),
  };

  const [rows, total] = await Promise.all([
    db.finContainment.findMany({
      where,
      orderBy: [{ status: "asc" }, { createdAt: "desc" }], // active ("active" < "released") first
      skip,
      take,
    }),
    db.finContainment.count({ where }),
  ]);

  const data: FinintContainmentRow[] = rows.map((c) => ({
    id: c.id,
    scopeType: c.scopeType,
    scopeId: c.scopeId,
    scopeLabel: c.scopeLabel,
    ruleCode: c.ruleCode,
    reason: c.reason,
    findingId: c.findingId,
    amountAtRiskMinor: c.amountAtRiskMinor,
    status: c.status,
    reviewDueAt: c.reviewDueAt.toISOString(),
    createdBy: c.createdBy,
    createdAt: c.createdAt.toISOString(),
    releasedAt: c.releasedAt ? c.releasedAt.toISOString() : null,
    releasedBy: c.releasedBy,
    releaseNote: c.releaseNote,
  }));
  return okPaged(data, { page, size, total });
});
