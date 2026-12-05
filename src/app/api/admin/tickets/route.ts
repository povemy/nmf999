import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { handle, okPaged, getPagination } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { db } from "@/lib/db";
import type { AdminTicketsQuery, AdminTicketRow } from "@/lib/types/api-contract";

// GET /api/admin/tickets?status=&source=&page=&size=
// source filter (2026-12-05 refactor): "buyer" = buyer complaints routed to
// sellers (escalation visibility for platform mediation), "seller" = legacy
// seller-filed tickets, omitted = all.
export const GET = handle(async (req: NextRequest) => {
  await requireAdmin();
  const url = new URL(req.url);
  const { page, size, skip, take } = getPagination(url);
  const status: AdminTicketsQuery["status"] = url.searchParams.get("status") ?? undefined;
  const source = url.searchParams.get("source");

  const where: Prisma.SupportTicketWhereInput = {
    ...(status && status !== "all" ? { status } : {}),
    ...(source === "buyer" || source === "seller" ? { openedByType: source } : {}),
  };

  const [rows, total] = await Promise.all([
    db.supportTicket.findMany({
      where,
      include: {
        messages: { orderBy: { createdAt: "desc" }, take: 1 },
        _count: { select: { messages: true } },
      },
      orderBy: { updatedAt: "desc" },
      skip,
      take,
    }),
    db.supportTicket.count({ where }),
  ]);

  // store names resolved manually (no relation declared on SupportTicket)
  const storeIds = [...new Set(rows.map((t) => t.storeId).filter((x): x is string => !!x))];
  const stores = storeIds.length ? await db.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true, slug: true } }) : [];
  const stMap = new Map(stores.map((s) => [s.id, s]));

  const data: AdminTicketRow[] = rows.map((t) => ({
    id: t.id,
    storeId: t.storeId,
    sellerEmail: t.sellerEmail,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    contextType: t.contextType,
    contextId: t.contextId,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
    store: t.storeId ? (stMap.get(t.storeId) ?? null) : null,
    openedByType: t.openedByType,
    buyerEmail: t.buyerEmail,
    escalatedAt: t.escalatedAt ? t.escalatedAt.toISOString() : null,
    lastMessage: t.messages[0]
      ? {
          id: t.messages[0].id,
          ticketId: t.messages[0].ticketId,
          authorType: t.messages[0].authorType,
          authorLabel: t.messages[0].authorLabel,
          body: t.messages[0].body,
          createdAt: t.messages[0].createdAt.toISOString(),
        }
      : null,
    messageCount: t._count.messages,
  }));
  return okPaged(data, { page, size, total });
});
