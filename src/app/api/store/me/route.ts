import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { requireActiveSellerStore } from "@/lib/auth";
import { safeRefreshWalletCache } from "@/lib/ledger";
import { getSellerEmailVerifiedAt } from "@/lib/seller-email-verification";
import type { SellerMeData, SellerWallet } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/store/me — seller + store + wallet + onboarding checklist + stats.
//
// PHASE 2.3 (C2.7): the seller object now carries emailVerified /
// emailVerifiedAt — the CONSOLE's honest signal for the “Verify your email”
// card. The read is tolerant (stale client / un-migrated column → null = NOT
// verified), and the main seller query uses an explicit field list that
// EXCLUDES emailVerifiedAt so the un-migrated dev server keeps serving.
export const GET = handle(async () => {
  const { me, store } = await requireActiveSellerStore();

  // SLOW-008 (browser-audit Task 2-c) — the 30-day revenue window is pushed
  // into the Prisma where clause (same window the JS filter used to apply);
  // the DB does the bounding instead of pulling every paid order EVER.
  const cutoff30 = new Date(Date.now() - 30 * 86400000);

  const [sellerRow, productCount, bankVerified, orders30, emailVerifiedAt, walletRow, ordersCount] = await Promise.all([
    // PHASE 2.3 select hygiene (C2.7): explicit fields EXCLUDING the
    // un-migrated Seller.emailVerifiedAt (default select → P2022 pre-
    // migration 20261107000000); the verified timestamp is read tolerantly
    // below/above via getSellerEmailVerifiedAt (null = NOT verified).
    db.seller.findUnique({
      where: { id: me.id },
      select: {
        id: true,
        fullName: true,
        phone: true,
        status: true,
        kycStatus: true,
        riskTier: true,
        planCode: true,
        marketplaceOptIn: true,
        submittedAt: true,
        rejectReason: true,
      },
    }),
    db.product.count({ where: { storeId: store.id, status: { not: "archived" } } }),
    db.bankAccount.findFirst({ where: { sellerId: me.id, verified: true } }),
    db.order.findMany({
      where: { storeId: store.id, paidAt: { not: null, gte: cutoff30 } },
      select: { totalMinor: true, paidAt: true },
    }),
    getSellerEmailVerifiedAt(me.id),
    // SLOW-008 (browser-audit fix) — the wallet row and the orders count used
    // to be two SEQUENTIAL rounds AFTER this Promise.all (wallet findUnique →
    // ordersCount); folding them into the same batch removes two full DB
    // round-trips from every /api/store/me read (this route fires on every
    // seller entry). me.id is already resolved — same seller the row lookup
    // below used to key off.
    db.wallet.findUnique({ where: { sellerId: me.id } }),
    db.order.count({ where: { storeId: store.id } }),
  ]);

  const checklist = {
    profile: !!(sellerRow?.fullName && sellerRow?.phone),
    storeIdentity: !!(store.name && store.tagline),
    kyc: sellerRow?.kycStatus === "approved",
    bank: !!bankVerified,
    products: productCount > 0,
  };

  let step: string;
  if (sellerRow?.status === "active") step = "done";
  else if (sellerRow?.status === "pending_review") step = "under_review";
  else if (sellerRow?.status === "rejected") step = "rejected";
  else if (sellerRow?.status === "suspended" || sellerRow?.status === "terminated") step = "suspended";
  else if (Object.values(checklist).every(Boolean)) step = "submit";
  else step = "setup";

  // Rows are already bounded to paidAt >= cutoff30 by the where clause above
  // (and paidAt is non-null there), so the old JS filter is gone — the sum is
  // identical to what it produced.
  const revenue30dMinor = orders30.reduce((s, o) => s + o.totalMinor, 0);

  let wallet: Awaited<ReturnType<typeof db.wallet.findUnique>> = null;
  if (sellerRow && walletRow) {
    // SLOW-008 (Task 2-c) — safeRefresh (TTL + in-flight memoized, contention-
    // safe — see lib/ledger.ts) instead of the bare refreshWalletCache: this
    // route is fetched by the shell AND the dashboard, so the un-memoized
    // full-ledger scan used to run on every read. Same read-back shape as
    // /api/store/wallet: re-read the refreshed columns, fall back to the
    // cached row on skip/failure.
    const r = await safeRefreshWalletCache(walletRow.id);
    wallet = r.refreshed ? await db.wallet.findUnique({ where: { id: walletRow.id } }) : r.cached;
  }

  const walletView: SellerWallet | null = wallet
    ? {
        ...wallet,
        createdAt: wallet.createdAt.toISOString(),
        updatedAt: wallet.updatedAt.toISOString(),
      }
    : null;

  const payload: SellerMeData = {
    seller: {
      id: me.id,
      email: me.email,
      fullName: me.fullName,
      displayName: me.displayName,
      phone: sellerRow?.phone ?? null,
      status: sellerRow?.status ?? me.status,
      kycStatus: sellerRow?.kycStatus ?? null,
      riskTier: sellerRow?.riskTier ?? null,
      planCode: sellerRow?.planCode ?? null,
      marketplaceOptIn: sellerRow?.marketplaceOptIn ?? true,
      submittedAt: sellerRow?.submittedAt ? sellerRow.submittedAt.toISOString() : null,
      rejectReason: sellerRow?.rejectReason ?? null,
      // PHASE 2.3 (C2.7) — honest email-verification state: null timestamp
      // (or storage not migrated yet) is reported as NOT verified.
      emailVerified: emailVerifiedAt != null,
      emailVerifiedAt: emailVerifiedAt ? emailVerifiedAt.toISOString() : null,
    },
    store: {
      id: store.id,
      name: store.name,
      slug: store.slug,
      tagline: store.tagline,
      logoUrl: store.logoUrl,
      bannerUrl: store.bannerUrl,
      description: store.description,
      status: store.status,
      supportEmail: store.supportEmail,
      supportPhone: store.supportPhone,
      whatsapp: store.whatsapp,
      // marketplaceOptIn lives on the Seller record — surface it under store for the settings UI
      marketplaceOptIn: sellerRow?.marketplaceOptIn ?? true,
      theme: store.themeJson,
      // Storefront display + home organization (seller store settings work
      // order) — the Storefront settings tab hydrates from this payload.
      cardShowStars: store.cardShowStars,
      cardMetric: store.cardMetric,
      homeShowFeatured: store.homeShowFeatured,
      homeShowFresh: store.homeShowFresh,
      homeFeaturedFirst: store.homeFeaturedFirst,
    },
    wallet: walletView,
    onboarding: { step, checklist },
    stats: { ordersCount, productCount, revenue30dMinor },
  };
  return ok(payload);
});
