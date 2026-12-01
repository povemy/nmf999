import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { parseJson } from "@/lib/json";
import type { AdminPdpaRequestRow } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// G4.7 (PDPA DSR log) — GET /api/admin/pdpa-requests?page=&size= (RBAC logs.view)
// ---------------------------------------------------------------------------
// The DataSubjectRequest table is the compliance record for every data-export /
// erasure request served to a shopper (it deliberately survives the account).
// This read-only listing feeds admin SYS-07 "Data Requests (PDPA)". Cap choice:
// `logs.view` — the SAME capability that gates the activity/audit log views
// (superadmin | ops | finance): a DSR log is a system/compliance view of the
// same data class, so no new cap string was needed.
//
// `userDeleted` is computed WITHOUT N+1: the page's userLabels are resolved
// against live ShopperUser emails in ONE findMany (set-diff). Strategy-B
// (anonymized) accounts count as deleted — the original label no longer
// matches any live row. metaJson is summarized to a single item count.
export const GET = handle(async (req: NextRequest) => {
  await requireCap("logs.view");
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);

  const [rows, total] = await Promise.all([
    db.dataSubjectRequest.findMany({
      orderBy: { createdAt: "desc" },
      skip,
      take,
      select: {
        id: true, userType: true, userLabel: true, type: true,
        status: true, strategy: true, reason: true, metaJson: true, createdAt: true,
      },
    }),
    db.dataSubjectRequest.count(),
  ]);

  const labels = [...new Set(rows.map((r) => r.userLabel))];
  const live = labels.length
    ? await db.shopperUser.findMany({ where: { email: { in: labels } }, select: { email: true } })
    : [];
  const liveEmails = new Set(live.map((s) => s.email));

  const data: AdminPdpaRequestRow[] = rows.map((r) => {
    const meta = parseJson<Record<string, Record<string, number>>>(r.metaJson, {});
    const metaCount =
      r.metaJson == null
        ? null
        : Object.values(meta.sections ?? {})
            .concat(Object.values(meta.scrubbed ?? {}), Object.values(meta.deleted ?? {}))
            .reduce((s, n) => s + (typeof n === "number" ? n : 0), 0) || null;
    return {
      id: r.id,
      userType: r.userType,
      userLabel: r.userLabel,
      type: r.type,
      status: r.status,
      strategy: r.strategy,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
      userDeleted: !liveEmails.has(r.userLabel),
      metaCount,
    };
  });
  return okPaged(data, { page, size, total });
});
