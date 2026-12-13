import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { FinintFindingRow } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/finint/findings — the §7.3 searchable investigation queue.
// ----------------------------------------------------------------------------
// Filters: status (default open+escalated = the actionable queue), severity,
// pillar, q (free text over code/title/subjectLabel/subjectId), assignedTo.
// Ordered by severity rank then lastSeenAt (freshest incidents on top).
// RBAC (§7.5): finance.integrity — investigation evidence is sensitive.
// ============================================================================
const SEVERITY_ORDER: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

export const GET = handle(async (req: NextRequest) => {
  await requireCap("finance.integrity");
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);

  const status = url.searchParams.get("status") ?? "open";
  const severity = url.searchParams.get("severity");
  const pillar = url.searchParams.get("pillar");
  const q = url.searchParams.get("q")?.trim() ?? "";
  const assignedTo = url.searchParams.get("assignedTo")?.trim() ?? "";

  const where: Prisma.FinFindingWhereInput = {
    ...(status === "all"
      ? {}
      : status === "open"
        ? { status: { in: ["open", "escalated"] } } // the actionable queue
        : { status }),
    ...(severity && severity !== "all" ? { severity } : {}),
    ...(pillar && pillar !== "all" ? { pillar } : {}),
    ...(assignedTo ? { assignedTo } : {}),
    ...(q
      ? {
          OR: [
            { code: { contains: q, mode: "insensitive" } },
            { title: { contains: q, mode: "insensitive" } },
            { subjectLabel: { contains: q, mode: "insensitive" } },
            { subjectId: { contains: q, mode: "insensitive" } },
          ],
        }
      : {}),
  };

  const [rows, total] = await Promise.all([
    db.finFinding.findMany({
      where,
      orderBy: [{ lastSeenAt: "desc" }],
      skip,
      take,
    }),
    db.finFinding.count({ where }),
  ]);

  // Most severe first — the queue must put money at risk above metadata.
  rows.sort((a, b) => (SEVERITY_ORDER[b.severity] ?? 0) - (SEVERITY_ORDER[a.severity] ?? 0));

  const data: FinintFindingRow[] = rows.map((f) => ({
    id: f.id,
    scanId: f.scanId,
    code: f.code,
    severity: f.severity,
    pillar: f.pillar,
    title: f.title,
    subjectType: f.subjectType,
    subjectId: f.subjectId,
    subjectLabel: f.subjectLabel,
    expectedMinor: f.expectedMinor,
    actualMinor: f.actualMinor,
    amountAtRiskMinor: f.amountAtRiskMinor,
    status: f.status,
    occurrenceCount: f.occurrenceCount,
    assignedTo: f.assignedTo,
    assignedAt: f.assignedAt ? f.assignedAt.toISOString() : null,
    firstSeenAt: f.firstSeenAt.toISOString(),
    lastSeenAt: f.lastSeenAt.toISOString(),
    resolvedAt: f.resolvedAt ? f.resolvedAt.toISOString() : null,
    resolvedBy: f.resolvedBy,
    resolutionNote: f.resolutionNote,
    escalatedAt: f.escalatedAt ? f.escalatedAt.toISOString() : null,
  }));
  return okPaged(data, { page, size, total });
});
