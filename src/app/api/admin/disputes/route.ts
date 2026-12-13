import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireAnyCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { AdminDisputesData } from "@/lib/types/api-contract";

// GET /api/admin/disputes?status=&page=&size=
export const GET = handle(async (req: NextRequest) => {
  // 3-stage audit fix (R1-B4): money/PII dispute list was on bare requireAdmin —
  // aligned to the sibling after-sales family cap (moderator holds no money cap).
  await requireAnyCap("refunds.manage", "disputes.manage");
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);
  const status = url.searchParams.get("status");

  const where: Prisma.DisputeWhereInput = status && status !== "all" ? { status } : {};

  const [rows, total] = await Promise.all([
    db.dispute.findMany({
      where,
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
            totalMinor: true,
            customerName: true,
            customerEmail: true,
            store: { select: { id: true, name: true, slug: true } },
          },
        },
      },
      orderBy: { createdAt: "desc" },
      skip,
      take,
    }),
    db.dispute.count({ where }),
  ]);

  // Dispute rows (incl. the slim order context) match the contract shape;
  // only the Date fields need ISO conversion.
  const data: AdminDisputesData[] = rows.map((d) => ({
    ...d,
    resolvedAt: d.resolvedAt ? d.resolvedAt.toISOString() : null,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  }));
  return okPaged(data, { page, size, total });
});
