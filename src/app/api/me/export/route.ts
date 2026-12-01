import { db } from "@/lib/db";
import { handle, ok, errorRefId } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { recordEvent } from "@/lib/metrics";
import { parseJson, toJson } from "@/lib/json";
import type { MeExportData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// G4.7 (PDPA §30 data portability) — GET /api/me/export
// ---------------------------------------------------------------------------
// Assembles EVERYTHING the platform holds about the signed-in shopper into one
// JSON document and returns it as a FILE DOWNLOAD. The body keeps the standard
// {data} envelope (ok()); only the headers deviate:
//   Content-Disposition: attachment; filename="nomofee-data-export-<id>-<date>.json"
//   Cache-Control: no-store
// Caps (documented in docs/security/pdpa-dsr.md): notifications ≤ 200 (newest
// first), userActivity ≤ 500, chat messages ≤ 1000 newest across all threads.
// Sections with no natural bound (orders/reviews/vouchers/…) are uncapped —
// they are the shopper's own history and sandbox scale is bounded.
//
// The DataSubjectRequest log row + recordEvent are best-effort: a logging
// failure must NEVER fail the download after the data has been assembled (the
// download is the point) — it degrades to a console.error with a refId, the
// same pattern handle() uses for unhandled errors.
const NOTIF_CAP = 200;
const ACTIVITY_CAP = 500;
const MESSAGE_CAP = 1000;

export const GET = handle(async () => {
  const me = await requireShopper();

  // profile — every ShopperUser scalar EXCEPT passwordHash.
  const user = await db.shopperUser.findUnique({
    where: { id: me.id },
    select: {
      id: true, email: true, fullName: true, username: true, avatarUrl: true,
      membershipLevel: true, followingCount: true, followerCount: true,
      phone: true, status: true, lastLoginAt: true, createdAt: true, updatedAt: true,
    },
  });

  const [addresses, orders, reviews, wallet, vouchers, follows, notifications, activities, rewards, threads, sessionCount] =
    await Promise.all([
      db.address.findMany({ where: { shopperId: me.id }, orderBy: { createdAt: "desc" } }),
      db.order.findMany({
        where: { shopperId: me.id },
        orderBy: { createdAt: "desc" },
        select: {
          orderNumber: true, status: true, currency: true, subtotalMinor: true,
          discountMinor: true, shippingMinor: true, taxMinor: true, totalMinor: true,
          customerName: true, customerEmail: true, customerPhone: true,
          shippingAddressJson: true, customerNote: true, createdAt: true,
          items: { select: { title: true, variantLabel: true, qty: true, unitPriceMinor: true } },
        },
      }),
      db.review.findMany({
        where: { shopperId: me.id },
        orderBy: { createdAt: "desc" },
        select: {
          rating: true, title: true, body: true, reply: true, status: true,
          customerName: true, createdAt: true,
          product: { select: { slug: true, title: true } },
        },
      }),
      db.shopperWallet.findUnique({
        where: { userId: me.id },
        select: { balanceMinor: true, coinBalance: true, payLaterLimitMinor: true, payLaterUsedMinor: true },
      }),
      db.userVoucher.findMany({
        where: { userId: me.id },
        orderBy: { claimedAt: "desc" },
        select: {
          status: true, claimedAt: true, usedAt: true,
          voucher: { select: { code: true, title: true, kind: true } },
        },
      }),
      db.storeFollow.findMany({
        where: { shopperUserId: me.id },
        orderBy: { createdAt: "desc" },
        select: { createdAt: true, store: { select: { slug: true, name: true } } },
      }),
      db.notification.findMany({
        where: { shopperUserId: me.id },
        orderBy: { createdAt: "desc" },
        take: NOTIF_CAP,
        select: { type: true, title: true, body: true, readAt: true, createdAt: true },
      }),
      db.userActivity.findMany({
        where: { userId: me.id },
        orderBy: { createdAt: "desc" },
        take: ACTIVITY_CAP,
        select: { productId: true, activityType: true, createdAt: true },
      }),
      db.membershipReward.findMany({
        where: { shopperId: me.id },
        orderBy: { createdAt: "desc" },
        select: { kind: true, points: true, note: true, createdAt: true, reversedAt: true, reversalReason: true },
      }),
      db.chatThread.findMany({
        where: { shopperId: me.id },
        orderBy: { lastMessageAt: "desc" },
        select: {
          id: true,
          subject: true, contextType: true, orderNumber: true, createdAt: true,
          lastMessageAt: true,
          store: { select: { slug: true, name: true } },
        },
      }),
      db.session.count({ where: { userType: "shopper", userId: me.id } }),
    ]);

  // Chat messages: cap 1000 NEWEST across all threads (one query, grouped in
  // memory) — a long-lived account can own far more; the cap bounds payload.
  const messages = threads.length
    ? await db.chatMessage.findMany({
        where: { thread: { shopperId: me.id } },
        orderBy: { createdAt: "desc" },
        take: MESSAGE_CAP,
        select: { threadId: true, senderType: true, senderName: true, body: true, readAt: true, createdAt: true },
      })
    : [];
  const byThread = new Map<string, typeof messages>();
  for (const m of messages) {
    const list = byThread.get(m.threadId) ?? [];
    list.push(m);
    byThread.set(m.threadId, list);
  }

  const payload: MeExportData = {
    generatedAt: new Date().toISOString(),
    userId: me.id,
    profile: user
      ? {
          ...user,
          lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
          createdAt: user.createdAt.toISOString(),
          updatedAt: user.updatedAt.toISOString(),
        }
      : {},
    addresses: addresses.map((a) => ({
      label: a.label, name: a.name, phone: a.phone, line1: a.line1, city: a.city,
      state: a.state, postcode: a.postcode, isDefault: a.isDefault,
      createdAt: a.createdAt.toISOString(),
    })),
    orders: orders.map((o) => ({
      orderNumber: o.orderNumber, status: o.status, currency: o.currency,
      subtotalMinor: o.subtotalMinor, discountMinor: o.discountMinor,
      shippingMinor: o.shippingMinor, taxMinor: o.taxMinor, totalMinor: o.totalMinor,
      customerName: o.customerName, customerEmail: o.customerEmail, customerPhone: o.customerPhone,
      shippingAddress: parseJson<Record<string, unknown>>(o.shippingAddressJson, {}),
      customerNote: o.customerNote, createdAt: o.createdAt.toISOString(),
      items: o.items,
    })),
    reviews: reviews.map((r) => ({
      product: r.product, rating: r.rating, title: r.title, body: r.body, reply: r.reply,
      status: r.status, customerName: r.customerName, createdAt: r.createdAt.toISOString(),
    })),
    wallet: wallet ?? null,
    vouchers: vouchers.map((v) => ({
      code: v.voucher.code, title: v.voucher.title, kind: v.voucher.kind,
      status: v.status, claimedAt: v.claimedAt.toISOString(),
      usedAt: v.usedAt?.toISOString() ?? null,
    })),
    storeFollows: follows.map((f) => ({
      store: f.store, followedAt: f.createdAt.toISOString(),
    })),
    notifications: notifications.map((n) => ({
      type: n.type, title: n.title, body: n.body,
      readAt: n.readAt?.toISOString() ?? null, createdAt: n.createdAt.toISOString(),
    })),
    userActivity: activities.map((a) => ({
      productId: a.productId, activityType: a.activityType, createdAt: a.createdAt.toISOString(),
    })),
    membershipRewards: rewards.map((r) => ({
      kind: r.kind, points: r.points, note: r.note,
      createdAt: r.createdAt.toISOString(),
      reversedAt: r.reversedAt?.toISOString() ?? null, reversalReason: r.reversalReason,
    })),
    chatThreads: threads.map((t) => ({
      store: t.store, subject: t.subject, contextType: t.contextType, orderNumber: t.orderNumber,
      createdAt: t.createdAt.toISOString(), lastMessageAt: t.lastMessageAt.toISOString(),
      messages: (byThread.get(t.id) ?? []).map((m) => ({
        senderType: m.senderType, senderName: m.senderName, body: m.body,
        readAt: m.readAt?.toISOString() ?? null, createdAt: m.createdAt.toISOString(),
      })),
    })),
    activeSessionCount: sessionCount,
    caps: { notifications: NOTIF_CAP, userActivity: ACTIVITY_CAP, chatMessages: MESSAGE_CAP },
  };

  // Compliance log + metric — best-effort, never fails the download.
  recordEvent("pdpa.export", "ok");
  const counts = {
    profile: 1,
    addresses: payload.addresses.length,
    orders: payload.orders.length,
    reviews: payload.reviews.length,
    wallet: wallet ? 1 : 0,
    vouchers: payload.vouchers.length,
    storeFollows: payload.storeFollows.length,
    notifications: payload.notifications.length,
    userActivity: payload.userActivity.length,
    membershipRewards: payload.membershipRewards.length,
    chatThreads: payload.chatThreads.length,
    chatMessages: messages.length,
    activeSessions: sessionCount,
  };
  try {
    await db.dataSubjectRequest.create({
      data: {
        userType: "shopper",
        userId: me.id,
        userLabel: me.email,
        type: "export",
        status: "completed",
        metaJson: toJson({ sections: counts }),
      },
    });
  } catch (e) {
    console.error(`[pdpa.export] ref=${errorRefId()} DSR log write failed (download unaffected):`, e);
  }

  const ymd = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return ok(payload, {
    headers: {
      "Content-Disposition": `attachment; filename="nomofee-data-export-${me.id}-${ymd}.json"`,
      "Cache-Control": "no-store",
    },
  });
});
