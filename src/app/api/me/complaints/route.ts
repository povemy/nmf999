import { db } from "@/lib/db";
import { handle, ok, ApiError, notify, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";

// ============================================================================
// BUYER COMPLAINT CHANNEL (Phase 4-F) — platform channel, ROUTED TO SELLER
// FIRST. The buyer files a complaint against a store/order; the seller gets
// first-line responsibility to respond and resolve; unresolved complaints
// escalate to admin (/api/me/complaints/[id]/escalate). Admin retains full
// intervention capability at all times (tickets view).
//
// GET  /api/me/complaints — the buyer's complaint list + message threads.
// POST /api/me/complaints — {storeId?, orderNumber?, subject, body}
// ============================================================================

export const GET = handle(async () => {
  const me = await requireShopper();
  const tickets = await db.supportTicket.findMany({
    where: { shopperId: me.id, openedByType: "buyer" },
    orderBy: { updatedAt: "desc" },
    take: 100,
    include: { messages: { orderBy: { createdAt: "asc" } } },
  });
  // SupportTicket.storeId is a plain string (no FK by design) — join in-memory.
  const storeIds = [...new Set(tickets.map((t) => t.storeId).filter((s): s is string => Boolean(s)))];
  const stores = storeIds.length ? await db.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true, slug: true } }) : [];
  const storeById = new Map(stores.map((s) => [s.id, s]));
  return ok({
    complaints: tickets.map((t) => ({
      id: t.id,
      subject: t.subject,
      status: t.status,
      storeName: t.storeId ? storeById.get(t.storeId)?.name ?? null : null,
      storeSlug: t.storeId ? storeById.get(t.storeId)?.slug ?? null : null,
      contextType: t.contextType,
      contextId: t.contextId,
      escalatedAt: t.escalatedAt ? t.escalatedAt.toISOString() : null,
      createdAt: t.createdAt.toISOString(),
      updatedAt: t.updatedAt.toISOString(),
      messages: t.messages.map((m) => ({
        authorType: m.authorType, // buyer | seller | admin
        authorLabel: m.authorLabel,
        body: m.body,
        createdAt: m.createdAt.toISOString(),
      })),
    })),
  });
});

export const POST = handle(async (req: Request) => {
  const me = await requireShopper();
  const body = (await req.json().catch(() => ({}))) as { storeId?: string; orderNumber?: string; subject?: string; body?: string };

  const subject = String(body.subject ?? "").trim();
  const text = String(body.body ?? "").trim();
  if (subject.length < 4 || subject.length > 120) throw new ApiError(400, "VALIDATION", "Subject must be 4–120 characters");
  if (text.length < 10 || text.length > 4000) throw new ApiError(400, "VALIDATION", "Please describe your complaint (10–4000 characters)");

  // Resolve the store: explicit storeId, or via the buyer's own order number.
  let storeId: string | null = typeof body.storeId === "string" && body.storeId ? body.storeId : null;
  let orderId: string | null = null;
  let orderNumber: string | null = null;
  if (typeof body.orderNumber === "string" && body.orderNumber.trim()) {
    const order = await db.order.findFirst({
      where: { orderNumber: body.orderNumber.trim().toUpperCase(), shopperId: me.id },
      select: { id: true, orderNumber: true, storeId: true },
    });
    if (!order) throw new ApiError(404, "NOT_FOUND", "No order with that number on your account");
    storeId = order.storeId;
    orderId = order.id;
    orderNumber = order.orderNumber;
  }
  if (!storeId) throw new ApiError(400, "VALIDATION", "storeId or orderNumber is required");

  const store = await db.store.findUnique({ where: { id: storeId }, select: { id: true, name: true, seller: { select: { email: true } } } });
  if (!store) throw new ApiError(404, "NOT_FOUND", "Store not found");

  const ticket = await db.supportTicket.create({
    data: {
      storeId: store.id,
      sellerEmail: store.seller?.email ?? null,
      subject,
      status: "open",
      priority: "normal",
      contextType: orderId ? "order" : null,
      contextId: orderId,
      openedByType: "buyer",
      shopperId: me.id,
      buyerEmail: me.email,
      messages: {
        create: {
          authorType: "buyer",
          authorLabel: me.fullName || me.email,
          body: text,
        },
      },
    },
  });

  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: "complaint.filed",
    entityType: "support_ticket",
    entityId: ticket.id,
    meta: { storeId: store.id, orderNumber },
  });
  // Route to the seller — first-line responsibility.
  if (store.seller?.email) {
    await notify({
      event: "complaint.filed",
      channel: "email",
      recipient: store.seller.email,
      subject: `New buyer complaint: ${subject}`,
      dedupKey: `complaint_filed:${ticket.id}`,
    }).catch(() => undefined);
  }
  return ok({ id: ticket.id, status: ticket.status });
});
