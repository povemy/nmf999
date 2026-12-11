"use client";

// ============================================================================
// SELLER OVERVIEW DASHBOARD (2026-12-11 redesign — reference-design build).
// ----------------------------------------------------------------------------
// Vertical arrangement, per the reference:
//   1. Email verification banner (native-notification style, real workflow)
//   2. Three-column band: Today | Last 7 days | Available e-wallet
//   3. ONE unified Pending actions panel (three horizontally organised task
//      sections — NOT three floating cards)
//   4. Two-column band: Low stock | Latest orders
//
// DATA INTEGRITY — this is a presentation-layer redesign only. Every counter
// and monetary amount stays wired to the live payloads:
//   • /api/store/dashboard — cards, wallet, lowStock, latestOrders,
//     pendingActions (incl. the 2026-12-11 openAfterSalesRequests counter:
//     buyer-filed refund/return/exchange requests awaiting the seller)
//   • /api/store/me — me.seller.emailVerified for the banner (server-truth)
//   • /api/store/terms — the live hold-window copy on the e-wallet panel
//   • /api/store/inventory/adjust — the +10 quick restock
// The former quick-stats strip and PlatformFeeStagesCard moved to the Wallet
// view (fee money is tracked there) so the Overview matches the reference.
// ============================================================================

import { apiSend, CardsSkeleton, RowsSkeleton, formatMinor, holdAfterPayment, runMutation, useApi, useSellerTerms, type SellerNav } from "./ui-bits";
import { Card, CardContent } from "@/components/ui/card";
import type { InventoryAdjustData, SellerDashboardData, SellerMeData } from "@/lib/types/api-contract";
import { EmailVerificationBanner } from "./dashboard/verification-banner";
import { SellerSummarySection } from "./dashboard/summary-section";
import { PendingActionsPanel } from "./dashboard/pending-actions-panel";
import { LowStockPanel, LatestOrdersPanel } from "./dashboard/activity-section";

export default function SellerDashboard({ onNavigate }: { onNavigate: (n: SellerNav) => void }) {
  const { data, loading, error, refetch } = useApi<SellerDashboardData>("/api/store/dashboard");
  // SLOW-008 (browser-audit fix) — this useApi call shares the in-flight
  // request + 15s settled cache with the shell's own /api/store/me fetch.
  // The overview reads me.seller.emailVerified (verification banner) only.
  const { data: me, refetch: refetchMe } = useApi<SellerMeData>("/api/store/me");
  // Live platform terms (hold window) for the e-wallet panel's release copy.
  const { terms } = useSellerTerms();

  const restock = async (variantId: string, title: string) => {
    const ok = await runMutation(
      () => apiSend<InventoryAdjustData>("POST", "/api/store/inventory/adjust", { variantId, delta: 10, reason: "restock" }),
      `Restocked +10 — ${title}`
    );
    if (ok) refetch();
  };

  if (error) {
    return (
      <Card className="border-rose-200/70">
        <CardContent className="p-6 text-sm text-rose-600">Failed to load dashboard: {error}</CardContent>
      </Card>
    );
  }

  if (loading || !data) {
    return (
      <div className="space-y-5">
        <CardsSkeleton count={3} />
        <RowsSkeleton rows={3} />
      </div>
    );
  }

  return (
    <div className="space-y-6 sm:space-y-7">
      {/* 1 — email verification banner (disappears once verified) */}
      <EmailVerificationBanner verified={me?.seller.emailVerified ?? false} onVerified={() => void refetchMe()} />

      {/* 2 — Today | Last 7 days | Available e-wallet */}
      <SellerSummarySection
        cards={{ today: data.cards.today, "7d": data.cards["7d"] }}
        wallet={{ availableMinor: data.wallet?.availableMinor ?? 0, pendingMinor: data.wallet?.pendingMinor ?? 0 }}
        holdCopy={terms ? holdAfterPayment(terms) : "after the clearing hold"}
        onOpenInsights={() => onNavigate({ view: "insights" })}
        onOpenWallet={() => onNavigate({ view: "wallet" })}
      />

      {/* 3 — unified pending actions panel */}
      <PendingActionsPanel
        pending={{
          unfulfilledPaidOrders: data.pendingActions.unfulfilledPaidOrders,
          openAfterSalesRequests: data.pendingActions.openAfterSalesRequests ?? 0,
          productsPendingReview: data.pendingActions.productsPendingReview,
        }}
        onNavigate={onNavigate}
      />

      {/* 4 — Low stock | Latest orders */}
      {/* [&>*]:min-w-0 — grid items default to min-width:auto, so the rows'
          intrinsic min-content (nowrap pills, order numbers) used to blow the
          track out past the viewport on phones (content clipped, not
          scrollable). Same fix the Orders detail grid uses. */}
      <div className="grid gap-4 [&>*]:min-w-0 lg:grid-cols-2 lg:gap-6">
        <LowStockPanel items={data.lowStock} onRestock={restock} onViewAll={() => onNavigate({ view: "products" })} />
        <LatestOrdersPanel
          orders={data.latestOrders}
          onOpenOrder={(orderId) => onNavigate({ view: "orders", orderId })}
          onViewAll={() => onNavigate({ view: "orders" })}
        />
      </div>

      {/* Screen-reader summary of the money figures (visual design carries no
          hidden meaning) */}
      <p className="sr-only">
        Today: {data.cards.today.orders} orders, {formatMinor(data.cards.today.revenueMinor)} revenue. Last 7 days:{" "}
        {data.cards["7d"].orders} orders, {formatMinor(data.cards["7d"].revenueMinor)} revenue. Available e-wallet{" "}
        {formatMinor(data.wallet?.availableMinor ?? 0)}.
      </p>
    </div>
  );
}
