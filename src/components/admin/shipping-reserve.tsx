"use client";
// ============================================================================
// SHIPPING RESERVE DASHBOARD (Admin → Finance → "Shipping Reserve").
// ----------------------------------------------------------------------------
// The three-way buyer payment allocation (spec: NOMOFEE MANDATORY THREE-WAY
// BUYER PAYMENT ALLOCATION, 2026-12-14) splits the buyer's shipping money out
// of the seller credit into a restricted, order-specific PLATFORM:
// SHIPPING_RESERVE liability at capture (T1) — never seller payable, never
// withdrawable, never revenue. This console makes that machinery visible and
// actionable in one place:
//   • KPIs — available reserve, allocation, consumption (T-EP1), refunds
//     (T5), released buffer (T-EP2/-R) and shortfall collections (T-EP3)
//   • RECONCILIATION — ledger truth (CR−DR on the reserve account) vs the
//     state-row projection Σ remaining, mirroring the finint watchdog check
//   • AGING — how long open reserves have been held (stale = paid orders
//     whose shipping never consumed — the follow-up signal)
//   • COURIER PIPELINE — shipment status mix + quotes pending cost
//     reconciliation + the live shipping policies
//   • FLOW — the five-stage money story with its journal recipes
//   • RESERVES — every row clickable through to the order detail
// Read-only (money-tier caps mirror the Wallets/Ledger surfaces); the server
// is the enforcement boundary.
// ============================================================================
import { useState } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  ChevronRight,
  Coins,
  CreditCard,
  Landmark,
  Lock,
  RefreshCw,
  RotateCcw,
  TrendingDown,
  TrendingUp,
  Truck,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useApi } from "./use-api";
import {
  EmptyState,
  ErrorState,
  KpiCard,
  Money,
  PageHeader,
  StatusChip,
  TableSkeleton,
  fmtDT,
  timeAgo,
  TONE_CLASS,
} from "./ui-bits";
import type { AdminNav } from "./nav";
import type { AdminShippingReserveData, AdminShippingReserveItemRow, AdminShippingReserveSellerRow } from "@/lib/types/api-contract";
import { formatMinor } from "@/lib/money";

/* --------------------------------------------------- reserve status tones */

/** Lifecycle chips with a deliberate palette (StatusChip's generic tone map
 *  doesn't know these domain states): held = amber, mid-lifecycle = teal,
 *  fully consumed/refunded = emerald. */
function ReserveStatusChip({ status }: { status: string }) {
  const tone: "emerald" | "teal" | "amber" = status === "closed" ? "emerald" : status === "partially_consumed" ? "teal" : "amber";
  return (
    <Badge variant="outline" className={cn("capitalize", TONE_CLASS[tone])}>
      {status.replace(/_/g, " ")}
    </Badge>
  );
}

const AGING_TONES: Record<string, "emerald" | "teal" | "amber" | "red"> = { d0_7: "emerald", d8_30: "teal", d31_90: "amber", d90p: "red" };

/* ------------------------------------------------------------ the view */

export function ShippingReserveView({ nav }: { nav: AdminNav }) {
  const [tab, setTab] = useState("open");
  const listUrl = `/api/admin/shipping-reserve?filter=${tab}`;
  const { data, error, loading, refetch } = useApi<AdminShippingReserveData>(listUrl);
  const d = data;

  const agingMax = Math.max(1, ...(d?.aging ?? []).map((b) => b.amountMinor));

  // Per-seller P&L platform totals (the Σ footer of the panel).
  const sellerTotals = (d?.sellers ?? []).reduce(
    (a, s) => ({
      sellers: a.sellers + 1,
      creditedMinor: a.creditedMinor + s.unusedCreditedMinor,
      borneMinor: a.borneMinor + s.shortfallBorneMinor,
      netMinor: a.netMinor + s.netShippingPnlMinor,
    }),
    { sellers: 0, creditedMinor: 0, borneMinor: 0, netMinor: 0 }
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="Shipping Reserve"
        description="Buyer-funded shipping held in the restricted per-order PLATFORM:SHIPPING_RESERVE liability — allocation, courier consumption, refunds and reconciliation at a glance."
        actions={
          <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => void refetch()}>
            <RefreshCw className="mr-2 h-4 w-4" /> Refresh
          </Button>
        }
      />

      {error ? (
        <ErrorState message={error} onRetry={() => void refetch()} />
      ) : loading || !d ? (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-[104px] animate-pulse rounded-xl border bg-muted/40" />
          ))}
        </div>
      ) : (
        <>
          {/* ---------------------------------------------------- KPI row */}
          <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
            <KpiCard
              icon={Coins}
              label="Available reserve"
              value={<Money minor={d.summary.availableMinor} bold />}
              tone="teal"
              sub={
                d.summary.openCount > 0
                  ? `${d.summary.openCount} open order${d.summary.openCount === 1 ? "" : "s"}${
                      d.summary.oldestOpenDays != null ? ` · oldest ${d.summary.oldestOpenDays}d` : ""
                    }`
                  : "nothing currently held"
              }
            />
            <KpiCard
              icon={Landmark}
              label="Allocated lifetime"
              value={<Money minor={d.summary.totalAllocatedMinor} bold />}
              sub={`${d.summary.openCount + d.summary.closedCount} order${d.summary.openCount + d.summary.closedCount === 1 ? "" : "s"} captured`}
            />
            <KpiCard
              icon={Truck}
              label="Consumed by bookings"
              value={<Money minor={d.summary.consumedMinor} bold />}
              sub="T-EP1 reserve-sourced legs"
            />
            <KpiCard icon={RotateCcw} label="Refunded to buyers" value={<Money minor={d.summary.refundedMinor} bold />} sub="T5 three-way reversals" />
            <KpiCard icon={ArrowDownToLine} label="Released buffer" value={<Money minor={d.summary.releasedMinor} bold />} sub="T-EP2 unused shipping" />
            <KpiCard
              icon={AlertTriangle}
              label="Shortfall collected"
              value={<Money minor={d.summary.shortfallMinor} bold />}
              tone={d.summary.shortfallMinor > 0 ? "amber" : "plain"}
              sub="T-EP3 courier overages"
            />
          </div>

          {/* ------------------------------- reconciliation + accounts + policy */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
            <Card className="py-0 xl:col-span-3">
              <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
                <CardTitle className="flex items-center gap-2 text-sm font-extrabold tracking-tight text-slate-900">
                  Ledger truth vs projection
                </CardTitle>
                <CardDescription>PLATFORM:SHIPPING_RESERVE journal balance against the reserve state rows — the same equation the finint watchdog re-derives per order</CardDescription>
              </CardHeader>
              <CardContent className="px-4 pb-4 sm:px-6 sm:pb-5">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Ledger (CR − DR)</p>
                      <Money minor={d.ledgerBalanceMinor} bold />
                    </div>
                    <ChevronRight className="hidden h-4 w-4 text-muted-foreground sm:block" />
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Projection (Σ remaining)</p>
                      <Money minor={d.projectionBalanceMinor} bold />
                    </div>
                  </div>
                  <StatusChip status={d.reconciled ? "match" : "mismatch"} />
                </div>

                <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Shipping clearing</p>
                    <Money minor={d.clearingBalanceMinor} bold className="block" />
                    <p className="mt-1 text-[11px] text-muted-foreground">in-flight courier legs (T-EP1…T-EP4 net to zero as shipments settle)</p>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">EP prepaid</p>
                    <Money minor={d.prepaidBalanceMinor} bold className="block" />
                    <p className="mt-1 text-[11px] text-muted-foreground">EasyParcel master account asset</p>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">Live policies</p>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      <Badge variant="outline" className={TONE_CLASS.teal}>{d.policy.chargeProvider === "easyparcel" ? "EasyParcel bookings" : "mock courier"}</Badge>
                      <Badge variant="outline" className={TONE_CLASS.slate}>
                        {d.policy.unusedPolicy === "seller_credit" ? "unused → seller" : "unused → platform"}
                      </Badge>
                      <Badge variant="outline" className={TONE_CLASS.amber}>shortfall borne by {d.policy.shortfallBearer}</Badge>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* ------------------------------------------------ aging + pipeline */}
            <div className="grid grid-cols-1 gap-4 xl:col-span-2 xl:grid-cols-1">
              <Card className="py-0">
                <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
                  <CardTitle className="text-sm font-extrabold tracking-tight text-slate-900">Aging of open reserves</CardTitle>
                  <CardDescription>Buyer shipping money still held — old buckets deserve a follow-up</CardDescription>
                </CardHeader>
                <CardContent className="space-y-2.5 px-4 pb-4 sm:px-6 sm:pb-5">
                  {d.aging.every((b) => b.count === 0) ? (
                    <p className="text-sm text-muted-foreground">No open reserves — nothing is currently held.</p>
                  ) : (
                    d.aging.map((b) => (
                      <div key={b.key}>
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium">{b.label}</span>
                          <span className="text-muted-foreground">
                            {b.count} order{b.count === 1 ? "" : "s"} · <Money minor={b.amountMinor} muted />
                          </span>
                        </div>
                        <div className="mt-1 h-2 overflow-hidden rounded-full bg-muted">
                          <div
                            className={cn(
                              "h-full rounded-full",
                              AGING_TONES[b.key] === "emerald" && "bg-emerald-500/80",
                              AGING_TONES[b.key] === "teal" && "bg-teal-500/80",
                              AGING_TONES[b.key] === "amber" && "bg-amber-500/80",
                              AGING_TONES[b.key] === "red" && "bg-rose-500/80"
                            )}
                            style={{ width: `${Math.max(b.amountMinor > 0 ? 4 : 0, Math.round((b.amountMinor / agingMax) * 100))}%` }}
                          />
                        </div>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>

              <Card className="py-0">
                <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
                  <CardTitle className="text-sm font-extrabold tracking-tight text-slate-900">Courier pipeline</CardTitle>
                  <CardDescription>
                    {d.shipments.total} shipment{d.shipments.total === 1 ? "" : "s"} · {d.shipments.pendingReconciliation} awaiting cost reconciliation
                  </CardDescription>
                </CardHeader>
                <CardContent className="px-4 pb-4 sm:px-6 sm:pb-5">
                  {d.shipments.statusCounts.length === 0 ? (
                    <p className="text-sm text-muted-foreground">No shipments booked yet.</p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {d.shipments.statusCounts.map((s) => (
                        <StatusChip key={s.status} status={s.status} className="px-2 py-0.5 text-[11px]" />
                      ))}
                    </div>
                  )}
                  {d.shipments.pendingReconciliation > 0 ? (
                    <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-400">
                      {d.shipments.pendingReconciliation} booked quote{d.shipments.pendingReconciliation === 1 ? "" : "s"} with the actual courier cost still unreconciled.
                    </p>
                  ) : null}
                </CardContent>
              </Card>
            </div>
          </div>

          {/* ------------------------------------------------ flow explainer */}
          <Card className="py-0">
            <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
              <CardTitle className="text-sm font-extrabold tracking-tight text-slate-900">How buyer shipping money flows</CardTitle>
              <CardDescription>Five stages, every movement a balanced journal — never seller payable, never platform revenue</CardDescription>
            </CardHeader>
            <CardContent className="px-4 pb-4 sm:px-6 sm:pb-5">
              <ol className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-5">
                {[
                  { icon: CreditCard, title: "Capture", desc: "Buyer pays; shipping splits out of the seller credit", tag: "T1" },
                  { icon: Lock, title: "Hold", desc: "Parked in the order-specific restricted reserve", tag: "SHIPPING_RESERVE" },
                  { icon: Truck, title: "Consume", desc: "EasyParcel booking draws the quoted amount", tag: "T-EP1" },
                  { icon: Landmark, title: "Settle", desc: "Actual courier cost from the master prepaid", tag: "T-EP4" },
                  { icon: ArrowDownToLine, title: "Adjust", desc: "Unused returned / shortfall collected / refunds reversed", tag: "T-EP2/-R · T-EP3 · T5" },
                ].map((s, i) => (
                  <li key={s.title} className="relative rounded-lg border bg-muted/30 p-3">
                    <div className="flex items-center gap-2">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-teal-100/70 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300">
                        <s.icon className="h-3.5 w-3.5" />
                      </span>
                      <p className="text-xs font-bold text-slate-900">
                        {i + 1}. {s.title}
                      </p>
                      <ArrowRight className="ml-auto hidden h-3.5 w-3.5 text-muted-foreground xl:block" />
                    </div>
                    <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">{s.desc}</p>
                    <Badge variant="outline" className={cn("mt-2 font-mono text-[10px]", TONE_CLASS.slate)}>{s.tag}</Badge>
                  </li>
                ))}
              </ol>
            </CardContent>
          </Card>

          {/* ------------------------------- per-seller shipping P&L (Option A) */}
          <Card className="py-0">
            <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
              <CardTitle className="text-sm font-extrabold tracking-tight text-slate-900">Seller shipping P&amp;L</CardTitle>
              <CardDescription>
                {sellerTotals.sellers} seller{sellerTotals.sellers === 1 ? "" : "s"} · unused credited {formatMinor(sellerTotals.creditedMinor)} · shortfalls borne {formatMinor(sellerTotals.borneMinor)} · net {formatMinor(sellerTotals.netMinor)}
              </CardDescription>
            </CardHeader>
            <CardContent className="px-2 pb-4 sm:px-4">
              <SellerPnlTable rows={d.sellers} />
              <p className="px-2 text-[11px] text-muted-foreground">
                Money truth from the journal: credits are T-EP2 legs to the seller's payable, debits are seller-borne T-EP3 shortfalls. Platform-absorbed shortfalls and retained surpluses never touch a seller account, so they never appear here.
              </p>
            </CardContent>
          </Card>

          {/* ---------------------------------------------------- reserves list */}
          <Card className="py-0">
            <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
              <CardTitle className="text-sm font-extrabold tracking-tight text-slate-900">Reserves</CardTitle>
              <CardDescription>Click a row to open the order — every reserve is one order's frozen shipping snapshot</CardDescription>
            </CardHeader>
            <CardContent className="px-2 pb-4 sm:px-4">
              <Tabs
                value={tab}
                onValueChange={(v) => setTab(v)}
              >
                <div className="px-2 sm:px-0">
                  <TabsList className="h-auto">
                    <TabsTrigger value="open" className="min-h-[44px]">Open ({d.summary.openCount})</TabsTrigger>
                    <TabsTrigger value="closed" className="min-h-[44px]">Closed ({d.summary.closedCount})</TabsTrigger>
                    <TabsTrigger value="all" className="min-h-[44px]">All ({d.summary.openCount + d.summary.closedCount})</TabsTrigger>
                  </TabsList>
                </div>
                <TabsContent value={tab} className="mt-4">
                  <ReserveTable
                    rows={d.items}
                    loading={loading}
                    error={error}
                    onRetry={() => void refetch()}
                    onOpenOrder={(orderId) => nav.navigate("order-detail", { orderId })}
                  />
                </TabsContent>
              </Tabs>
            </CardContent>
          </Card>

          <p className="text-[11px] text-muted-foreground">
            Snapshot generated {fmtDT(d.generatedAt)} · ledger remains the source of truth; ShippingReserve rows are the queryable projection.
          </p>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ table */

function ReserveTable({
  rows,
  loading,
  error,
  onRetry,
  onOpenOrder,
}: {
  rows: AdminShippingReserveItemRow[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onOpenOrder: (orderId: string) => void;
}) {
  return (
    <div className="overflow-x-auto">
      {error ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : loading ? (
        <TableSkeleton rows={6} cols={7} />
      ) : rows.length === 0 ? (
        <EmptyState
          title="No reserves in this view"
          hint="Reserves appear the moment a paid order includes buyer-funded shipping (shipping > RM0 at checkout)."
        />
      ) : (
        <div className="max-h-[480px] overflow-y-auto [scrollbar-width:thin] [scrollbar-color:rgba(20,184,166,0.45)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-teal-600/30 hover:[&::-webkit-scrollbar-thumb]:bg-teal-600/50">
          <Table>
            <TableHeader className="sticky top-0 z-10 bg-card">
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Seller</TableHead>
                <TableHead className="hidden text-right lg:table-cell">Allocated</TableHead>
                <TableHead className="hidden text-right lg:table-cell">Consumed</TableHead>
                <TableHead className="hidden text-right xl:table-cell">Refunded</TableHead>
                <TableHead className="hidden text-right xl:table-cell">Released</TableHead>
                <TableHead className="hidden text-right xl:table-cell">Shortfall</TableHead>
                <TableHead className="text-right">Remaining</TableHead>
                <TableHead className="hidden xl:table-cell">Reserve</TableHead>
                <TableHead className="hidden 2xl:table-cell">Provider</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow
                  key={r.id}
                  className="cursor-pointer hover:bg-teal-50/50"
                  onClick={() => onOpenOrder(r.orderId)}
                  aria-label={`Order ${r.orderNumber} — ${r.status.replace(/_/g, " ")} — open order detail`}
                >
                  <TableCell>
                    <p className="font-mono text-xs font-semibold">{r.orderNumber}</p>
                    <p className="text-[11px] text-muted-foreground">captured {timeAgo(r.createdAt)}</p>
                  </TableCell>
                  <TableCell>
                    <p className="max-w-[160px] truncate text-sm font-medium">{r.sellerName ?? "—"}</p>
                    <p className="max-w-[160px] truncate text-[11px] text-muted-foreground">{r.storeName ?? r.orderStatus ?? ""}</p>
                  </TableCell>
                  <TableCell className="hidden text-right lg:table-cell"><Money minor={r.allocatedMinor} muted /></TableCell>
                  <TableCell className="hidden text-right lg:table-cell">
                    <Money minor={r.consumedMinor} muted className={cn(r.consumedMinor > 0 && "text-teal-700 dark:text-teal-300")} />
                  </TableCell>
                  <TableCell className="hidden text-right xl:table-cell"><Money minor={r.refundedMinor} muted /></TableCell>
                  <TableCell className="hidden text-right xl:table-cell"><Money minor={r.releasedMinor} muted /></TableCell>
                  <TableCell className="hidden text-right xl:table-cell">
                    <Money minor={r.shortfallMinor} muted className={cn(r.shortfallMinor > 0 && "text-amber-700 dark:text-amber-400")} />
                  </TableCell>
                  <TableCell className="text-right">
                    <Money minor={r.remainingMinor} bold className={cn(r.remainingMinor > 0 && "text-teal-700 dark:text-teal-300")} />
                  </TableCell>
                  <TableCell className="hidden xl:table-cell"><ReserveStatusChip status={r.status} /></TableCell>
                  <TableCell className="hidden text-xs text-muted-foreground 2xl:table-cell">{r.provider ?? "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------ per-seller shipping P&L */

/** Option A panel — per-seller outcome of the two reconciliation tails:
 *  unused shipping credited back (T-EP2, emerald) vs shortfall collected
 *  (T-EP3 seller-borne, amber), with the net lifetime P&L as the headline.
 *  Zero ledger change: this reads what already happened, it never posts. */
function SellerPnlTable({ rows }: { rows: AdminShippingReserveSellerRow[] }) {
  if (rows.length === 0) {
    return (
      <EmptyState
        title="No seller shipping activity yet"
        hint="Rows appear once a shipment reconciles with unused shipping returned or a shortfall collected — every leg lands here per seller."
      />
    );
  }

  const totals = rows.reduce(
    (a, s) => ({
      orders: a.orders + s.ordersWithShipping,
      heldMinor: a.heldMinor + s.currentlyHeldMinor,
      releasedMinor: a.releasedMinor + s.releasedMinor,
      creditedMinor: a.creditedMinor + s.unusedCreditedMinor,
      borneMinor: a.borneMinor + s.shortfallBorneMinor,
      netMinor: a.netMinor + s.netShippingPnlMinor,
    }),
    { orders: 0, heldMinor: 0, releasedMinor: 0, creditedMinor: 0, borneMinor: 0, netMinor: 0 }
  );

  return (
    <div className="max-h-[420px] overflow-y-auto [scrollbar-width:thin] [scrollbar-color:rgba(20,184,166,0.45)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-teal-600/30 hover:[&::-webkit-scrollbar-thumb]:bg-teal-600/50">
      <Table>
        <TableHeader className="sticky top-0 z-10 bg-card">
          <TableRow>
            <TableHead>Seller</TableHead>
            <TableHead className="hidden text-right lg:table-cell">Orders</TableHead>
            <TableHead className="hidden text-right md:table-cell">Currently held</TableHead>
            <TableHead className="hidden text-right xl:table-cell">Released</TableHead>
            <TableHead className="text-right">Unused credited</TableHead>
            <TableHead className="text-right">Shortfalls borne</TableHead>
            <TableHead className="text-right">Net P&amp;L</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((s) => (
            <TableRow key={s.walletId} aria-label={`${s.sellerName ?? s.walletId} — shipping P&L`}>
              <TableCell>
                <p className="max-w-[180px] truncate text-sm font-medium">{s.sellerName ?? "—"}</p>
                <p className="max-w-[180px] truncate text-[11px] text-muted-foreground">{s.sellerEmail ?? s.walletId}</p>
              </TableCell>
              <TableCell className="hidden text-right text-xs text-muted-foreground lg:table-cell">{s.ordersWithShipping || "—"}</TableCell>
              <TableCell className="hidden text-right md:table-cell">
                <Money minor={s.currentlyHeldMinor} muted className={cn(s.currentlyHeldMinor > 0 && "text-teal-700 dark:text-teal-300")} />
              </TableCell>
              <TableCell className="hidden text-right xl:table-cell"><Money minor={s.releasedMinor} muted /></TableCell>
              <TableCell className="text-right">
                <Money
                  minor={s.unusedCreditedMinor}
                  className={cn(s.unusedCreditedMinor > 0 && "text-emerald-700 dark:text-emerald-300")}
                />
                {s.unusedCreditEvents > 0 ? <p className="text-[11px] text-muted-foreground">{s.unusedCreditEvents} event{s.unusedCreditEvents === 1 ? "" : "s"}</p> : null}
              </TableCell>
              <TableCell className="text-right">
                <Money
                  minor={s.shortfallBorneMinor}
                  muted={s.shortfallBorneMinor === 0}
                  className={cn(s.shortfallBorneMinor > 0 && "text-amber-700 dark:text-amber-400")}
                />
                {s.shortfallEvents > 0 ? <p className="text-[11px] text-muted-foreground">{s.shortfallEvents} event{s.shortfallEvents === 1 ? "" : "s"}</p> : null}
              </TableCell>
              <TableCell className="text-right">
                {s.netShippingPnlMinor > 0 ? (
                  <span className="inline-flex items-center justify-end gap-1 tabular-nums font-semibold text-emerald-700 dark:text-emerald-300">
                    <TrendingUp className="h-3.5 w-3.5" /> {formatMinor(s.netShippingPnlMinor)}
                  </span>
                ) : s.netShippingPnlMinor < 0 ? (
                  <span className="inline-flex items-center justify-end gap-1 tabular-nums font-semibold text-rose-700 dark:text-rose-400">
                    <TrendingDown className="h-3.5 w-3.5" /> {formatMinor(s.netShippingPnlMinor)}
                  </span>
                ) : (
                  <Money minor={0} muted />
                )}
              </TableCell>
            </TableRow>
          ))}
          <TableRow className="border-t-2 bg-muted/30 hover:bg-muted/30">
            <TableCell className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Platform totals</TableCell>
            <TableCell className="hidden text-right text-xs text-muted-foreground lg:table-cell">{totals.orders}</TableCell>
            <TableCell className="hidden text-right md:table-cell"><Money minor={totals.heldMinor} muted bold /></TableCell>
            <TableCell className="hidden text-right xl:table-cell"><Money minor={totals.releasedMinor} muted /></TableCell>
            <TableCell className="text-right"><Money minor={totals.creditedMinor} bold className="text-emerald-700 dark:text-emerald-300" /></TableCell>
            <TableCell className="text-right"><Money minor={totals.borneMinor} bold className="text-amber-700 dark:text-amber-400" /></TableCell>
            <TableCell className="text-right">
              <Money minor={totals.netMinor} bold className={cn(totals.netMinor >= 0 ? "text-emerald-700 dark:text-emerald-300" : "text-rose-700 dark:text-rose-400")} />
            </TableCell>
          </TableRow>
        </TableBody>
      </Table>
    </div>
  );
}
