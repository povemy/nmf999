import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import type { SellerNotificationsData, SellerNotificationsMarkBody, SellerNotificationsMarkData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/store/notifications — seller in-app notification bell feed (FIN-3-c).
//
// Serves the NotificationLog rows that the finance flows already write for the
// seller's email with channel="inapp" (order.paid from FIN-2-b; payout
// requested/approved/paid/failed/rejected from FIN-2-a/FIN-3-b). This is a
// SEPARATE subsystem from the shopper bell — /api/me/notifications reads the
// `Notification` model and is intentionally untouched.
//
// Read state (seller feedback 2026-12-06): the badge used to be a 24h-recency
// heuristic that stayed lit no matter how often the seller read the panel. Now
// the Seller row carries two markers — inappSeenAt (bell opened; badge =
// inapp rows newer than this) and inappClearedAt ("Clear all" pressed; the
// feed itself trims to rows newer than this). A seller who never opened the
// bell (seenAt null) sees every row as new — honest first-run behavior.
//
// Bounded list, bell-scoped: latest 30 rows, no pagination.
export const GET = handle(async () => {
  const { me } = await requireActiveSellerStore();

  const seller = await db.seller.findUnique({
    where: { id: me.id },
    select: { inappSeenAt: true, inappClearedAt: true },
  });
  const seenAt = seller?.inappSeenAt ?? null;
  const clearedAt = seller?.inappClearedAt ?? null;

  const rows = await db.notificationLog.findMany({
    where: {
      recipient: me.email,
      channel: "inapp",
      // Cleared notifications stay cleared — the feed only carries rows newer
      // than the last "Clear all".
      ...(clearedAt ? { createdAt: { gt: clearedAt } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: 30,
  });
  const recentCount = await db.notificationLog.count({
    where: {
      recipient: me.email,
      channel: "inapp",
      // Never-seen sellers: everything is new (seenAt null → no filter).
      ...(seenAt ? { createdAt: { gt: seenAt } } : {}),
      ...(clearedAt ? { createdAt: { gt: clearedAt } } : {}),
    },
  });

  const payload: SellerNotificationsData = {
    notifications: rows.map((r) => ({
      id: r.id,
      // subject is nullable in the schema — fall back to the event name so the
      // bell never renders a blank row.
      subject: r.subject ?? r.event,
      createdAt: r.createdAt.toISOString(),
      event: r.event,
    })),
    recentCount,
    seenAt: seenAt ? seenAt.toISOString() : null,
  };
  return ok(payload);
});

// POST /api/store/notifications — bell read-state actions (seller feedback
// 2026-12-06). NotificationLog stays append-only (audit trail); read state
// lives on the Seller row instead:
//   action:"seen"  → inappSeenAt = now   (panel opened — badge clears)
//   action:"clear" → both = now          ("Clear all" — feed empties + badge)
export const POST = handle(async (req: Request) => {
  const { me } = await requireActiveSellerStore();
  const body = (await req.json().catch(() => ({}))) as SellerNotificationsMarkBody;

  if (body.action !== "seen" && body.action !== "clear") {
    throw new ApiError(400, "VALIDATION", "action must be \"seen\" or \"clear\"");
  }

  const now = new Date();
  await db.seller.update({
    where: { id: me.id },
    data:
      body.action === "clear"
        ? { inappSeenAt: now, inappClearedAt: now }
        : { inappSeenAt: now },
  });

  const payload: SellerNotificationsMarkData = { seenAt: now.toISOString() };
  return ok(payload);
});
