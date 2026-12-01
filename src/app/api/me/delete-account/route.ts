import { db } from "@/lib/db";
import { handle, ok, fail, errorRefId } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { verifyPasswordAsync, randomToken } from "@/lib/password";
import { rateLimit } from "@/lib/rate-limit";
import { affiliateBalances } from "@/lib/affiliate";
import { recordEvent } from "@/lib/metrics";
import { toJson } from "@/lib/json";
import { formatMinor } from "@/lib/money";
import type { DeleteAccountBody, DeleteAccountData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// G4.7 (PDPA §32 erasure) — POST /api/me/delete-account
// ---------------------------------------------------------------------------
// Body: {password, confirm:"DELETE"}. Identity is already established by the
// session; the password is RE-AUTHENTICATION (the same verifyPasswordAsync the
// login routes use) so a hijacked browser tab cannot erase the account, and
// typing DELETE is the explicit-intent proof.
//
// BUSINESS GUARDS (409 + actionable message + rejected DSR row):
//   ACTIVE_ORDERS        — orders not yet in a terminal status (the buyer-funnel
//                          non-terminal set: payment_pending/paid/processing/
//                          shipped/delivered/received + refunding — an in-flight
//                          refund is money in motion, so it blocks too)
//   WALLET_NONZERO       — ShopperWallet balanceMinor/coinBalance/payLaterUsedMinor > 0
//   PENDING_PAYOUT       — affiliate commissions not yet paid out, or a payout
//                          request in flight (requested|processing)
//
// STRATEGY (decided from schema reality, per request):
//   "hard"       — no AffiliateProfile exists → ShopperUser row is deletable
//                  (every FK is Cascade or nullable-SetNull: Address, Cart,
//                  ChatThread+ChatMessage, Notification, PaymentGroup,
//                  UserActivity, UserVoucher, ShopperWallet, StoreFollow all
//                  Cascade; Order.shopperId / Review.shopperId are optional
//                  relations → SetNull).
//   "anonymized" — AffiliateProfile.userId is a REQUIRED FK with default
//                  Restrict action, so a shopper who activated affiliate cannot
//                  have their ShopperUser row deleted. The row stays as a
//                  scrubbed shell (unusable password, unreachable reserved-
//                  domain email) while every cascade-class child row is deleted
//                  manually.
//
// FINANCIAL INTEGRITY IS SACRED — no Order/OrderItem/LedgerTxn/
// AffiliateCommission/AffiliateCommissionEntry/AffiliatePayout row is ever
// deleted by this route. Surviving Orders/Reviews are PII-scrubbed in place
// (financial fields untouched — idemKey/totals/status/history all preserved);
// the AffiliateProfile keeps code/slug/payoutRef (financial identity) with
// displayName/bio/avatarUrl scrubbed. Everything runs in ONE $transaction.
const TERMINAL_ORDER_STATUSES = ["completed", "cancelled", "partially_refunded", "refunded", "closed"];

/** Hash that can NEVER verify: verifyPasswordAsync splits on ":" and requires
 *  the "s1" version prefix, so "$deleted$" is a permanent non-match (no throw —
 *  the util wraps malformed hashes as `false`). */
const DELETED_PASSWORD_HASH = "$deleted$";

export const POST = handle(async (req: Request) => {
  rateLimit(req, "auth", 20); // credential endpoint → same throttle class as /api/me/password
  const me = await requireShopper();

  const body = (await req.json().catch(() => ({}))) as Partial<DeleteAccountBody>;
  const password = typeof body.password === "string" ? body.password : "";
  if (body.confirm !== "DELETE") {
    return fail(400, "VALIDATION", 'Type DELETE in the confirmation box to delete your account');
  }
  if (!password) {
    return fail(400, "VALIDATION", "Your password is required to delete your account");
  }

  const shopper = await db.shopperUser.findUnique({ where: { id: me.id } });
  if (!shopper || shopper.status !== "active") {
    return fail(401, "UNAUTHORIZED", "Shopper account unavailable");
  }
  // Re-auth — the same async scrypt verification the login route performs.
  // 403 (not 401): the session identity is fine; the CREDENTIAL failed.
  const pwOk = await verifyPasswordAsync(password, shopper.passwordHash);
  if (!pwOk) {
    return fail(403, "INVALID_CREDENTIALS", "Invalid email or password");
  }

  // ---- business guards -----------------------------------------------------
  const [activeOrders, wallet, affiliate] = await Promise.all([
    db.order.count({ where: { shopperId: me.id, status: { notIn: TERMINAL_ORDER_STATUSES } } }),
    db.shopperWallet.findUnique({ where: { userId: me.id } }),
    db.affiliateProfile.findUnique({ where: { userId: me.id } }),
  ]);

  const reject = async (reason: string, message: string) => {
    try {
      await db.dataSubjectRequest.create({
        data: {
          userType: "shopper", userId: me.id, userLabel: me.email,
          type: "delete", status: "rejected", reason,
          metaJson: toJson({ guards: { reason, activeOrders } }),
        },
      });
    } catch {
      /* the guard response is the contract; the log row is best-effort */
    }
    return fail(409, reason, message);
  };

  if (activeOrders > 0) {
    return reject(
      "ACTIVE_ORDERS",
      `You have ${activeOrders} order${activeOrders === 1 ? "" : "s"} still in progress (to pay, ship, receive, rate or refunding). Complete or cancel ${activeOrders === 1 ? "it" : "them"} before deleting your account.`
    );
  }
  if (wallet && (wallet.balanceMinor > 0 || wallet.coinBalance > 0 || wallet.payLaterUsedMinor > 0)) {
    return reject(
      "WALLET_NONZERO",
      `Your wallet is not empty (${formatMinor(wallet.balanceMinor)} balance, ${wallet.coinBalance} coins${wallet.payLaterUsedMinor > 0 ? `, ${formatMinor(wallet.payLaterUsedMinor)} pay-later outstanding` : ""}). Spend or withdraw it before deleting your account.`
    );
  }
  if (affiliate) {
    const balances = await affiliateBalances(affiliate.id);
    const outstanding =
      balances.pendingMinor + balances.approvedMinor + balances.availableMinor +
      balances.payoutInFlightMinor + balances.heldMinor;
    const openPayouts = await db.affiliatePayout.count({
      where: { affiliateId: affiliate.id, status: { in: ["requested", "processing"] } },
    });
    if (outstanding > 0 || openPayouts > 0) {
      return reject(
        "PENDING_PAYOUT",
        `Your affiliate account has unpaid commissions or a payout in flight (${formatMinor(outstanding)} outstanding${openPayouts > 0 ? `, ${openPayouts} payout${openPayouts === 1 ? "" : "s"} processing` : ""}). Settle them with finance before deleting your account.`
      );
    }
  }

  // ---- erasure (ONE transaction) -------------------------------------------
  const strategy: DeleteAccountData["strategy"] = affiliate ? "anonymized" : "hard";
  const counts = await db.$transaction(async (tx) => {
    // 1) Surviving Orders — scrub PII in place, detach the account pointer.
    //    Financials, idemKey, status, history: UNTOUCHED. customerEmail is a
    //    NOT NULL column → sentinel "" (no OTP can ever be requested again,
    //    fail-closed; the shipping address is replaced by a redaction marker).
    const orders = await tx.order.updateMany({
      where: { shopperId: me.id },
      data: {
        shopperId: null,
        customerName: "Deleted customer",
        customerEmail: "",
        customerPhone: null,
        customerNote: null,
        shippingAddressJson: '{"redacted":true}',
        cartToken: null,
      },
    });
    // 2) Surviving Reviews — scrub the author label; title/body/reply survive
    //    (product content, not account data). shopperId detached explicitly so
    //    the outcome is identical under either FK referential action.
    const reviews = await tx.review.updateMany({
      where: { shopperId: me.id },
      data: { shopperId: null, customerName: "Deleted user" },
    });
    // 3) Personal entitlements + auth artifacts (no FK from ShopperUser —
    //    plain-string shopperId/subjectId/actorId columns).
    const rewards = await tx.membershipReward.deleteMany({ where: { shopperId: me.id } });
    const otps = await tx.emailOtpChallenge.deleteMany({ where: { subjectId: me.id } });
    const activity = await tx.activityLog.deleteMany({ where: { actorType: "shopper", actorId: me.id } });
    const sessions = await tx.session.deleteMany({ where: { userType: "shopper", userId: me.id } });

    if (strategy === "anonymized") {
      if (!affiliate) throw new Error("INTERNAL: anonymized strategy requires an affiliate profile");
      // 4a) AffiliateProfile: keep the row (required FK target) and its
      //     financial identity (code/slug/payoutRef) — scrub human PII.
      await tx.affiliateProfile.update({
        where: { id: affiliate.id },
        data: { displayName: "Deleted user", bio: null, avatarUrl: null },
      });
      // 4b) Manually delete every cascade-class child (the FK still points at
      //     the surviving shell, so nothing cascades on its own).
      const addresses = await tx.address.deleteMany({ where: { shopperId: me.id } });
      const threads = await tx.chatThread.deleteMany({ where: { shopperId: me.id } }); // messages cascade from thread
      const notifications = await tx.notification.deleteMany({ where: { shopperUserId: me.id } });
      const userActivity = await tx.userActivity.deleteMany({ where: { userId: me.id } });
      const vouchers = await tx.userVoucher.deleteMany({ where: { userId: me.id } });
      const walletRows = await tx.shopperWallet.deleteMany({ where: { userId: me.id } });
      const follows = await tx.storeFollow.deleteMany({ where: { shopperUserId: me.id } });
      const carts = await tx.cart.deleteMany({ where: { shopperId: me.id } });
      const paymentGroups = await tx.paymentGroup.deleteMany({ where: { shopperId: me.id } });
      // 4c) Anonymize the account shell itself: unreachable reserved-domain
      //     email, uniq-safe random username, an unusable password hash.
      const suffix = randomToken(8);
      await tx.shopperUser.update({
        where: { id: me.id },
        data: {
          email: `deleted-${suffix}@users.invalid.nomofee`,
          username: `deleted-${suffix}`,
          passwordHash: DELETED_PASSWORD_HASH,
          fullName: "Deleted user",
          phone: null,
          avatarUrl: null,
        },
      });
      return {
        scrubbed: { orders: orders.count, reviews: reviews.count, affiliateProfile: 1, account: 1 },
        deleted: {
          membershipRewards: rewards.count, emailOtpChallenges: otps.count,
          activityLog: activity.count, sessions: sessions.count,
          addresses: addresses.count, chatThreads: threads.count,
          notifications: notifications.count, userActivity: userActivity.count,
          userVouchers: vouchers.count, wallets: walletRows.count,
          storeFollows: follows.count, carts: carts.count,
          paymentGroups: paymentGroups.count,
        },
      };
    }

    // 4a′) Hard delete: ShopperUser goes away — Address/Cart/ChatThread(+ChatMessage)/
    //      Notification/PaymentGroup/UserActivity/UserVoucher/ShopperWallet/
    //      StoreFollow cascade at the DB level; Orders/Reviews were already
    //      detached + scrubbed above.
    await tx.shopperUser.delete({ where: { id: me.id } });
    return {
      scrubbed: { orders: orders.count, reviews: reviews.count },
      deleted: {
        membershipRewards: rewards.count, emailOtpChallenges: otps.count,
        activityLog: activity.count, sessions: sessions.count,
        account: 1,
      },
    };
  });

  // ---- compliance record + response -----------------------------------------
  recordEvent("pdpa.delete_account", "completed");
  try {
    await db.dataSubjectRequest.create({
      data: {
        userType: "shopper", userId: me.id, userLabel: me.email,
        type: "delete", status: "completed", strategy,
        metaJson: toJson({ ...counts, strategy }),
      },
    });
  } catch (e) {
    // the erasure already committed — the log row is best-effort, but the
    // failure must be traceable server-side (same refId pattern as api.ts).
    console.error(`[pdpa.delete] ref=${errorRefId()} DSR log write failed (erasure unaffected):`, e);
  }
  const payload: DeleteAccountData = { deleted: true, strategy };
  return ok(payload);
});
