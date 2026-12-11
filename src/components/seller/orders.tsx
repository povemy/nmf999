"use client";
// Task 2-d — SD-04/05 Orders + Task 14-a rebuild: tabbed list with tracking
// badges, full detail (items, money, address, shipment panel, timeline),
// ShipOrderDialog (platform booking + manual), DeliverDialog (POD proof),
// refund-request actions, printable packing slip.
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import DeliverDialog from "./deliver-dialog";
import ShipOrderDialog from "./ship-order-dialog";
import ShipmentPanel from "./shipment-panel";
import {
  apiGet,
  apiGetPaged,
  apiSend,
  EmptyState,
  MoneyInput,
  RowsSkeleton,
  StatusChip,
  ageOf,
  fmtDateTime,
  formatMinor,
  holdAfterPayment,
  runMutation,
  useApi,
  useSellerTerms,
  type SellerNav,
} from "./ui-bits";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { SellerComplaintsPanel, SellerFraudReportsPanel, SellerReturnsPanel } from "./after-sales";
import { Textarea } from "@/components/ui/textarea";
import OrderStatusTracker from "@/components/order-status-tracker";
import type { FulfillData, FulfilmentPolicyData, RefundRequestData, SellerOrderDetailData, SellerOrderRow, SellerShippingQuoteData } from "@/lib/types/api-contract";
import {
  Activity,
  Archive,
  ArrowLeft,
  BadgeCheck,
  Banknote,
  CalendarX,
  ChevronDown,
  Circle,
  CircleDollarSign,
  ClipboardCheck,
  ClipboardList,
  Clock,
  Coins,
  LifeBuoy,
  Loader2,
  MapPin,
  Package,
  PackageCheck,
  Printer,
  RotateCcw,
  Search,
  Truck,
  Undo2,
  UserCheck,
  XCircle,
  type LucideIcon,
} from "lucide-react";

// ---------------------------------------------------------------- types

/** GET /api/store/orders/[id] view: the contract types `shippingAddress` as a
 *  loose Record<string, unknown>; the detail view + packing slip render a
 *  known subset of optional string fields, so that one field is re-narrowed
 *  here (everything else is SellerOrderDetailData verbatim). */
type OrderDetail = Omit<SellerOrderDetailData, "shippingAddress"> & {
  shippingAddress: { line1?: string; line2?: string; city?: string; postcode?: string; state?: string; country?: string };
};

const TABS = [
  { key: "to_fulfill", label: "To fulfill" },
  { key: "shipped", label: "Shipped" },
  { key: "done", label: "Completed" },
  { key: "cancelled", label: "Cancelled" },
  { key: "returns", label: "Refunds & Returns" },
  { key: "complaints", label: "Complaints" },
  { key: "fraud", label: "Fraud reports" },
  { key: "refunds", label: "Refunded" },
  { key: "all", label: "All" },
];

/** Order-list tabs that fetch /api/store/orders (the after-sales panels fetch
 *  their own data). The "refunded" tab is an ORDER-STATUS filter (orders in
 *  refunding/partially_refunded/refunded) — distinct from the "Refunds &
 *  Returns" request queue. The "cancelled" tab filters cancelled/closed
 *  orders (owner request 2026-12-12: cancelled orders used to be visible
 *  only under "All"). */
const LIST_TABS = ["to_fulfill", "shipped", "done", "cancelled", "refunds", "all"];

// ---------------------------------------------------------------- view

export default function SellerOrders({ focusOrderId, initialTab, onNavigate }: { focusOrderId?: string; initialTab?: string; onNavigate: (n: SellerNav) => void }) {
  const [tab, setTab] = useState(initialTab ?? "to_fulfill");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState<SellerOrderRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  // FULFILMENT COMMITMENT POLICY (2026-12-12 build, §1 dialog) — fetched once
  // per orders-view entry; useApi's settled cache dedupes remounts. Only the
  // deadline VALUE is dynamic (the dialog copy itself is the owner's locked
  // text); it defaults to the platform default (1) while loading or on error.
  const policyApi = useApi<FulfilmentPolicyData>("/api/store/fulfilment-policy");

  useEffect(() => {
     
    if (focusOrderId) setSelectedId(focusOrderId);
  }, [focusOrderId]);

  useEffect(() => {
    // after-sales panels fetch their own data (no order list fetch)
    if (!LIST_TABS.includes(tab)) return;
    let alive = true;
     
    setLoading(true);
    apiGetPaged<SellerOrderRow[]>(`/api/store/orders?status=${tab}&search=${encodeURIComponent(search)}&page=${page}&size=12`)
      .then(({ rows: r, meta }) => {
        if (!alive) return;
        setRows(r);
        setTotal(meta?.total ?? r.length);
      })
      .catch(() => alive && setRows([]))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [tab, search, page, tick]);

  // SLOW-009 (browser-audit fix) — back-from-detail used to refetch the ENTIRE
  // list unconditionally (setTick) even for a plain view-and-back with zero
  // mutations: every return cost a full round-trip + skeleton flash. The dirty
  // flag is set by the detail view's refreshAll (mutation aftermath — fulfill /
  // ship / deliver / refund-request) so only genuinely-changed lists refetch.
  const detailDirty = useRef(false);

  if (selectedId) {
    return (
      <OrderDetailView
        orderId={selectedId}
        deadlineWorkingDays={policyApi.data?.deadlineWorkingDays ?? 1}
        onMutated={() => {
          detailDirty.current = true;
        }}
        onGoAfterSales={() => {
          // close the detail and land on the after-sales queue tab
          setSelectedId(null);
          setTab("returns");
          setPage(1);
        }}
        onBack={() => {
          setSelectedId(null);
          if (detailDirty.current) {
            detailDirty.current = false;
            setTick((t) => t + 1);
          }
          onNavigate({ view: "orders" });
        }}
      />
    );
  }

  const totalPages = Math.max(1, Math.ceil(total / 12));

  // 2026-12-11 UX standardization — the after-sales panels (Refunds &
  // Returns / Complaints / Fraud) render INSIDE the tabbed page instead of
  // replacing it: the tab bar stays mounted at the top exactly like the
  // To fulfill/Shipped/Completed lists (the owner-observed "Returns page
  // switched to a tab-less, back-button-less page" inconsistency). Each
  // panel fetches its own data; the search box is list-only.

  return (
    <div className="space-y-4">
      <Tabs value={tab} onValueChange={(v) => { setTab(v); setPage(1); }}>
        <TabsList className="flex w-full flex-wrap justify-start gap-1 sm:w-auto">
          {TABS.map((t) => (
            <TabsTrigger key={t.key} value={t.key} className="min-h-[36px]">
              {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </Tabs>

      {tab === "returns" ? (
        <SellerReturnsPanel />
      ) : tab === "complaints" ? (
        <SellerComplaintsPanel />
      ) : tab === "fraud" ? (
        <SellerFraudReportsPanel />
      ) : (
        <>
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Search order number, customer, email…"
              className="pl-8 sm:max-w-sm"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
            />
          </div>

      {loading ? (
        <RowsSkeleton rows={5} />
      ) : rows.length === 0 ? (
        <EmptyState icon={<ClipboardList className="h-8 w-8" />} title="No orders here" hint="Orders appear as shoppers check out on your storefront." />
      ) : (
        <div className="overflow-x-auto rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Order</TableHead>
                <TableHead>Customer</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Items</TableHead>
                <TableHead className="text-right">Total</TableHead>
                <TableHead className="text-right">Paid</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((o) => (
                <TableRow key={o.id} className="cursor-pointer" onClick={() => setSelectedId(o.id)}>
                  <TableCell>
                    <p className="font-medium">{o.orderNumber}</p>
                    <p className="text-xs text-muted-foreground">{ageOf(o.createdAt)}</p>
                  </TableCell>
                  <TableCell>
                    <p className="max-w-40 truncate">{o.customerName}</p>
                    <p className="max-w-40 truncate text-xs text-muted-foreground">{o.customerEmail}</p>
                  </TableCell>
                  <TableCell>
                    <StatusChip status={o.status} />
                    {o.trackingNumber ? (
                      <span
                        className="mt-1 inline-flex max-w-36 items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                        title={`Courier tracking: ${o.trackingNumber}`}
                      >
                        <Truck className="h-3 w-3 shrink-0" />
                        <span className="truncate font-mono">{o.trackingNumber}</span>
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{o.itemCount}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatMinor(o.totalMinor)}</TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground">{o.paidAt ? fmtDateTime(o.paidAt) : "—"}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}

          {rows.length > 0 ? (
            <div className="flex items-center justify-between text-sm text-muted-foreground">
              <span>{total} order{total === 1 ? "" : "s"} · page {page} of {totalPages}</span>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</Button>
                <Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>Next</Button>
              </div>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- detail

/** Seller-facing "what happens next" line under the big status chip in the
 * Order status card — one sentence per order status so the card answers
 * "what do I do now" without the seller hunting for the action buttons. */
const STATUS_HINTS: Record<string, string> = {
  payment_pending: "Waiting for the buyer's payment — nothing to do yet.",
  payment_expired: "The payment window expired — this order will not proceed.",
  paid: "Payment received — pack the items, then mark the order fulfilled.",
  processing: "Fulfilled — book a courier or add tracking to ship it.",
  shipped: "With the courier — mark delivered once it arrives.",
  delivered: "Delivered — waiting for the buyer to confirm receipt.",
  received: "The buyer confirmed receipt.",
  completed: "Completed — nothing left to do on this order.",
  refunding: "A refund is in progress.",
  partially_refunded: "Partly refunded — the remainder follows the normal flow.",
  refunded: "Refunded — this order is closed.",
  cancelled: "Cancelled — no further action needed.",
  closed: "Closed — no further action needed.",
};

/** Lifecycle-honest request labels for the buyer-requests card — a request
 *  on an order that has not been delivered is a REFUND (nothing to ship
 *  back); post-delivery keeps the stored return/exchange meaning. */
const REQUEST_TYPE_LABELS: Record<string, string> = {
  refund: "Refund request",
  return: "Return request",
  exchange: "Exchange request",
};

// ---------------------------------------------------------------- timeline

/** Pictogram per history step (seller feedback 2026-12-06, shopper-tracking
 * reference): confirmed=clipboard, packed=box, shipped=truck, delivered=
 * parcel-check, received=buyer-check, plus refund / cancel glyphs. */
const TIMELINE_ICONS: Record<string, LucideIcon> = {
  payment_pending: Clock,
  payment_expired: CalendarX,
  paid: ClipboardCheck,
  processing: Package,
  shipped: Truck,
  delivered: PackageCheck,
  received: UserCheck,
  completed: BadgeCheck,
  refunding: Banknote,
  partially_refunded: Coins,
  refunded: Undo2,
  cancelled: XCircle,
  closed: Archive,
};

type TimelineTone = "good" | "warn" | "bad" | "neutral";
const TIMELINE_TONES: Record<string, TimelineTone> = {
  paid: "good",
  processing: "good",
  shipped: "good",
  delivered: "good",
  received: "good",
  completed: "good",
  refunding: "warn",
  partially_refunded: "warn",
  refunded: "warn",
  cancelled: "bad",
  payment_expired: "bad",
  payment_pending: "neutral",
  closed: "neutral",
};

/** Soft tint for past steps, solid fill for the current one (matches the
 * emerald/amber/rose language of StatusChip elsewhere in the app). */
const TONE_CIRCLES: Record<TimelineTone, { soft: string; filled: string }> = {
  good: {
    soft: "border-emerald-200 bg-emerald-50 text-emerald-600",
    filled: "border-emerald-600 bg-emerald-600 text-white ring-4 ring-emerald-600/10",
  },
  warn: {
    soft: "border-amber-200 bg-amber-50 text-amber-600",
    filled: "border-amber-600 bg-amber-600 text-white ring-4 ring-amber-600/10",
  },
  bad: {
    soft: "border-rose-200 bg-rose-50 text-rose-600",
    filled: "border-rose-600 bg-rose-600 text-white ring-4 ring-rose-600/10",
  },
  neutral: {
    soft: "border-slate-200 bg-slate-100 text-slate-500",
    filled: "border-slate-500 bg-slate-500 text-white ring-4 ring-slate-500/10",
  },
};

/** Chronological (oldest → newest, top → bottom) step list. Downward
 * chevrons between steps make the read direction explicit; each step carries
 * its own pictogram; the newest row is the filled "Current" one. */
function StatusTimeline({ history }: { history: OrderDetail["history"] }) {
  const last = history.length - 1;
  return (
    <ol className="space-y-0" aria-label="Order status history, oldest first">
      {history.map((h, i) => {
        const Icon = TIMELINE_ICONS[h.toStatus] ?? Circle;
        const tone = TONE_CIRCLES[TIMELINE_TONES[h.toStatus] ?? "neutral"];
        const isCurrent = i === last;
        return (
          <li key={h.id} className="flex gap-3" aria-current={isCurrent ? "step" : undefined}>
            {/* left rail: step icon circle + downward chevron connector */}
            <div className="flex flex-col items-center">
              <span
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border ${isCurrent ? tone.filled : tone.soft}`}
                aria-hidden="true"
              >
                <Icon className="h-4 w-4" />
              </span>
              {!isCurrent ? (
                <span className="flex w-4 flex-1 flex-col items-center" aria-hidden="true">
                  <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" />
                  <span className="w-px flex-1 border-l border-dashed border-muted-foreground/30" />
                </span>
              ) : null}
            </div>
            <div className={`min-w-0 flex-1 pt-1.5 ${isCurrent ? "" : "pb-6"}`}>
              <p className="flex flex-wrap items-center gap-2">
                <span className={`capitalize ${isCurrent ? "text-sm font-semibold" : "text-sm font-medium text-foreground/80"}`}>
                  {h.toStatus.replace(/_/g, " ")}
                </span>
                {isCurrent ? (
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
                    Current
                  </span>
                ) : null}
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">{fmtDateTime(h.createdAt)} · by {h.actor}</p>
              {h.note ? <p className="mt-0.5 text-xs text-muted-foreground">{h.note}</p> : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

function OrderDetailView({ orderId, deadlineWorkingDays, onBack, onMutated, onGoAfterSales }: { orderId: string; deadlineWorkingDays: number; onBack: () => void; onMutated: () => void; onGoAfterSales: () => void }) {
  const { data: order, loading, error, refetch } = useApi<OrderDetail>(`/api/store/orders/${orderId}`);
  // ADDENDUM #8 — live hold window for the money-panel note (was "7 days").
  const { terms } = useSellerTerms();
  const [shipOpen, setShipOpen] = useState(false);
  const [deliverOpen, setDeliverOpen] = useState(false);
  const [refundOpen, setRefundOpen] = useState(false);
  // FULFILMENT COMMITMENT (2026-12-12 policy build) — "Mark fulfilled" now
  // opens the §1 confirmation dialog FIRST; only its "Start processing"
  // button performs the POST (the old direct-call button let a click skip the
  // commitment disclosure). In-flight guarding lives inside the dialog.
  const [fulfillOpen, setFulfillOpen] = useState(false);
  const [shipmentTick, setShipmentTick] = useState(0);

  // SLOW-009 (browser-audit Task 2-c) — kill the detail-view waterfall: the
  // shipping-quote GET used to start only AFTER the order GET resolved
  // (ShipmentPanel mounted with the loaded order, then fetched, each leg
  // paying the full auth chain). The quote useApi is lifted HERE (keyed by
  // orderId + shipmentTick) so it fires on detail-view mount, in parallel
  // with the order fetch; the panel below consumes the in-flight/loaded
  // result as props and keeps its own loading/error visuals.
  const quoteApi = useApi<SellerShippingQuoteData>(`/api/store/shipping/quote?orderId=${orderId}`, [shipmentTick]);

  // Refetch the order AND the shipment brief (quote endpoint) after a mutation.
  // SLOW-009 — also flag the parent list dirty so backing out refetches the
  // rows (status badges change after fulfill/ship/refund actions).
  const refreshAll = () => {
    refetch();
    setShipmentTick((t) => t + 1);
    onMutated();
  };

  if (loading) return <RowsSkeleton rows={6} />;
  if (error || !order) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" onClick={onBack} className="gap-1.5"><ArrowLeft className="h-4 w-4" /> Back to orders</Button>
        <Card><CardContent className="p-6 text-sm text-rose-600">Could not load order{error ? `: ${error}` : ""}</CardContent></Card>
      </div>
    );
  }

  const commission = order.items.reduce((s, i) => s + i.commissionMinor, 0);
  const net = order.totalMinor - commission;
  // "Mark fulfilled" renders while paid OR processing, but is only ENABLED
  // while paid — once the order sits in Processing the button greys out
  // (seller feedback 2026-12-06: it used to stay clickable and every extra
  // click appended another duplicate Processing row to the timeline).
  const canFulfill = order.status === "paid" || order.status === "processing";
  const fulfillLocked = order.status !== "paid";
  const canShip = order.status === "paid" || order.status === "processing";
  const canDeliver = order.status === "shipped";
  const canRefund = ["paid", "processing", "shipped", "delivered", "received", "completed"].includes(order.status);

  return (
    <div className="space-y-4">
      {/* print-only packing slip */}
      <PackingSlip order={order} />

      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <Button variant="ghost" onClick={onBack} className="gap-1.5">
          <ArrowLeft className="h-4 w-4" /> Orders
        </Button>
        <h2 className="text-lg font-semibold">{order.orderNumber}</h2>
        {/* Status now lives in its own dedicated card next to the timeline
            (seller feedback 2026-12-06) — the tiny header chip is gone. */}
        <span className="text-xs text-muted-foreground">
          {order.channel} · created {fmtDateTime(order.createdAt)}
        </span>
        <Button variant="outline" size="sm" className="ml-auto gap-1.5" onClick={() => window.print()}>
          <Printer className="h-3.5 w-3.5" /> Print packing slip
        </Button>
      </div>

      {/* BUYER AFTER-SALES REQUESTS (2026-12-11 fix) — the buyer's
          refund/return/exchange request state, previously invisible on the
          order page (the owner-observed gap). effectiveType is the
          lifecycle-honest classification (pre-delivery → "Refund request"). */}
      {order.returnRequests.length > 0 ? (
        <Card className="border-teal-200/70 bg-teal-50/40 print:hidden">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <LifeBuoy className="h-4 w-4 text-teal-700" /> Buyer requests
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {order.returnRequests.map((rq) => {
              const open = !["resolved", "rejected", "cancelled"].includes(rq.status);
              return (
                <div key={rq.id} className="rounded-xl border bg-card p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-sm font-medium">
                      {REQUEST_TYPE_LABELS[rq.effectiveType] ?? rq.effectiveType}
                      <span className="font-normal text-muted-foreground"> · filed {fmtDateTime(rq.createdAt)}</span>
                    </p>
                    <StatusChip status={rq.status} />
                  </div>
                  {rq.reason ? (
                    <p className="mt-1 line-clamp-2 text-xs text-muted-foreground" title={rq.reason}>{rq.reason}</p>
                  ) : null}
                  {open && rq.responseDueAt ? (
                    <p className="mt-1 text-[11px] font-medium text-amber-700">Respond by {fmtDateTime(rq.responseDueAt)}</p>
                  ) : null}
                  {rq.resolutionNote ? (
                    <p className="mt-1 text-[11px] text-muted-foreground">Resolution: {rq.resolutionNote}</p>
                  ) : null}
                </div>
              );
            })}
            <Button variant="outline" size="sm" onClick={onGoAfterSales} className="gap-1.5">
              <RotateCcw className="h-3.5 w-3.5" /> Manage in Refunds &amp; Returns
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {/* [&>*]:min-w-0 — grid items default to min-width:auto, so the Items
          table's intrinsic width used to blow the track out to ~540px on
          phones (whole page swiped sideways). min-w-0 lets every card shrink
          to the viewport; the table then scrolls inside its overflow-x-auto
          card content as intended. */}
      <div className="grid gap-4 lg:grid-cols-3 [&>*]:min-w-0">
        {/* items */}
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle className="text-sm">Items</CardTitle></CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Item</TableHead>
                  <TableHead className="text-right">Qty</TableHead>
                  <TableHead className="text-right">Unit</TableHead>
                  <TableHead className="text-right">Line total</TableHead>
                  <TableHead className="text-right">Commission</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {order.items.map((i) => (
                  <TableRow key={i.id}>
                    <TableCell>
                      <p className="font-medium">{i.title}</p>
                      {i.variantLabel ? <p className="text-xs text-muted-foreground">{i.variantLabel}</p> : null}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{i.qty}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatMinor(i.unitPriceMinor)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatMinor(i.lineSubtotalMinor - i.discountMinor)}</TableCell>
                    <TableCell className="text-right tabular-nums text-amber-600">{formatMinor(i.commissionMinor)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            {order.customerNote ? (
              <Alert className="mt-3">
                <AlertDescription className="text-xs">Customer note: {order.customerNote}</AlertDescription>
              </Alert>
            ) : null}
          </CardContent>
        </Card>

        {/* money panel */}
        <Card className="print:hidden">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><CircleDollarSign className="h-4 w-4 text-primary" /> Money</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm">
            <MoneyRow label="Subtotal" value={order.subtotalMinor} />
            {order.discountMinor > 0 ? <MoneyRow label={`Discount${order.couponCode ? ` (${order.couponCode})` : ""}`} value={-order.discountMinor} /> : null}
            {order.shippingMinor > 0 ? <MoneyRow label="Shipping" value={order.shippingMinor} /> : null}
            <Separator className="my-2" />
            <MoneyRow label="Order total" value={order.totalMinor} strong />
            <MoneyRow label="Platform commission" value={commission} tone="amber" />
            <MoneyRow label="Net to you" value={net} tone="green" strong />
            <Separator className="my-2" />
            <p className="text-xs text-muted-foreground">
              Paid via {order.paymentProvider ?? "—"}{order.latestPaymentRef ? ` · ref ${order.latestPaymentRef}` : ""}. Your net is
              held for {terms ? holdAfterPayment(terms) : "the clearing hold"} before it becomes available in your wallet.
            </p>
          </CardContent>
        </Card>

        {/* status & actions — seller feedback 2026-12-06: status used to be a
            tiny chip lost in the header and the action buttons floated in an
            unanchored row above the cards; both now live together in this
            dedicated card, placed beside the status timeline. */}
        <Card className="print:hidden">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><Activity className="h-4 w-4 text-primary" /> Order status</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* animated 5-stage progress (seller feedback 2026-12-06) — hero
                illustration + rail keyed to the current status, stocked with a
                mapping for every platform status */}
            <OrderStatusTracker status={order.status} />
            <div className="space-y-1.5">
              <StatusChip status={order.status} className="px-4 py-2 text-base" />
              <p className="text-xs leading-relaxed text-muted-foreground">
                {STATUS_HINTS[order.status] ?? "Current order state."}
              </p>
            </div>
            <div className="flex flex-col gap-2">
              {canFulfill ? (
                <Button
                  onClick={() => setFulfillOpen(true)}
                  disabled={fulfillLocked}
                  title={fulfillLocked ? "This order is already fulfilled" : undefined}
                  className="w-full gap-2 min-h-[44px] rounded-none"
                >
                  <PackageCheck className="h-4 w-4" /> Mark fulfilled
                </Button>
              ) : null}
              {canShip ? (
                <Button variant="outline" onClick={() => setShipOpen(true)} className="w-full gap-2 min-h-[44px] rounded-none">
                  <Truck className="h-4 w-4" /> Ship order
                </Button>
              ) : null}
              {canDeliver ? (
                <Button
                  onClick={() => setDeliverOpen(true)}
                  className="w-full gap-2 min-h-[44px] rounded-none bg-brand-gradient-deep text-white hover:opacity-90"
                >
                  <PackageCheck className="h-4 w-4" /> Mark delivered
                </Button>
              ) : null}
              {canRefund ? (
                <Button variant="outline" onClick={() => setRefundOpen(true)} className="w-full gap-2 min-h-[44px] rounded-none text-rose-600">
                  <Undo2 className="h-4 w-4" /> Request refund
                </Button>
              ) : null}
              {!canFulfill && !canShip && !canDeliver && !canRefund ? (
                <p className="rounded-lg border border-dashed px-3 py-2.5 text-center text-xs text-muted-foreground">
                  No actions for this status.
                </p>
              ) : null}
            </div>
            {order.trackingNumber ? (
              <p className="flex items-center gap-1.5 rounded-lg bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground">
                <Truck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{order.trackingProvider}: {order.trackingNumber}</span>
              </p>
            ) : null}
          </CardContent>
        </Card>

        {/* timeline — spans the two remaining columns beside the status card */}
        <Card className="print:hidden lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><RotateCcw className="h-4 w-4 text-primary" /> Status timeline</CardTitle>
            <p className="text-xs text-muted-foreground">Follow the arrows down — the latest status sits at the bottom.</p>
          </CardHeader>
          <CardContent>
            <StatusTimeline history={order.history} />
            {order.refunds.length > 0 ? (
              <>
                <Separator className="my-3" />
                <p className="text-sm font-medium">Refunds</p>
                <ul className="mt-1.5 space-y-1.5 text-xs">
                  {order.refunds.map((r) => (
                    <li key={r.id} className="flex items-center justify-between gap-2">
                      <span>{formatMinor(r.amountMinor)} · {r.reason ?? "no reason"}</span>
                      <StatusChip status={r.status} />
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </CardContent>
        </Card>

        {/* customer + address */}
        <Card className="print:hidden">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm"><MapPin className="h-4 w-4 text-primary" /> Customer & shipping</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1.5 text-sm">
            <p className="font-medium">{order.customerName}</p>
            <p className="text-muted-foreground">{order.customerEmail}</p>
            {order.customerPhone ? <p className="text-muted-foreground">{order.customerPhone}</p> : null}
            <Separator className="my-2" />
            <address className="not-italic leading-relaxed text-muted-foreground">
              {order.shippingAddress.line1 ? <span className="block">{order.shippingAddress.line1}</span> : null}
              {order.shippingAddress.line2 ? <span className="block">{order.shippingAddress.line2}</span> : null}
              <span className="block">
                {[order.shippingAddress.postcode, order.shippingAddress.city].filter(Boolean).join(" ")}
              </span>
              <span className="block">{[order.shippingAddress.state, order.shippingAddress.country || "Malaysia"].filter(Boolean).join(", ")}</span>
            </address>
          </CardContent>
        </Card>

        {/* shipment (platform booking brief or manual tracking) */}
        <ShipmentPanel
          orderId={order.id}
          quote={quoteApi}
          trackingNumber={order.trackingNumber}
          trackingProvider={order.trackingProvider}
          deliveredAt={order.deliveredAt}
        />
      </div>

      <FulfilmentConfirmDialog
        open={fulfillOpen}
        onOpenChange={setFulfillOpen}
        order={order}
        deadlineWorkingDays={deadlineWorkingDays}
        onDone={refreshAll}
      />
      <ShipOrderDialog open={shipOpen} onOpenChange={setShipOpen} order={order} onDone={refreshAll} />
      <DeliverDialog open={deliverOpen} onOpenChange={setDeliverOpen} order={order} onDone={refreshAll} />
      <RefundDialog open={refundOpen} onOpenChange={setRefundOpen} order={order} onDone={refreshAll} />
    </div>
  );
}

function MoneyRow({ label, value, tone, strong }: { label: string; value: number; tone?: "amber" | "green"; strong?: boolean }) {
  return (
    <div className="flex items-center justify-between gap-2">
      <span className={strong ? "font-medium" : "text-muted-foreground"}>{label}</span>
      <span
        className={
          "tabular-nums " +
          (tone === "amber" ? "text-amber-600" : tone === "green" ? "text-emerald-600" : "") +
          (strong ? " font-semibold" : "")
        }
      >
        {value < 0 ? `−${formatMinor(-value)}` : formatMinor(value)}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- fulfilment commitment dialog

/** §1 FULFILMENT COMMITMENT (2026-12-12 policy build) — the owner's LOCKED
 *  copy: do not reword, add or omit anything. ONLY the deadline VALUE is
 *  dynamic (GET /api/store/fulfilment-policy → deadlineWorkingDays). No
 *  sentence about the buyer's instant-cancel is included (owner decision).
 *  "Mark fulfilled" opens this dialog first; only "Start processing"
 *  performs the existing POST /api/store/orders/[id]/fulfill. 409s (the
 *  CANCELLATION_UNDER_REVIEW freeze while an admin-review cancellation is
 *  open, ORDER_CANCELLED, INVALID_STATUS) surface the API message verbatim
 *  via runMutation's error toast. */
function FulfilmentConfirmDialog({
  open,
  onOpenChange,
  order,
  deadlineWorkingDays,
  onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  order: OrderDetail;
  /** WD+N deadline from the fulfilment policy; 1 (platform default) while the
   *  policy GET is loading or failed — never blocks the seller. */
  deadlineWorkingDays: number;
  onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);

  const confirm = async () => {
    if (busy) return; // in-flight guard — no duplicate POSTs
    setBusy(true);
    const ok = await runMutation(
      () => apiSend<FulfillData>("POST", `/api/store/orders/${order.id}/fulfill`),
      `Order ${order.orderNumber} marked fulfilled`,
    );
    setBusy(false);
    if (ok) {
      onOpenChange(false);
      onDone();
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (busy ? undefined : onOpenChange(o))}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Start Processing Order?</DialogTitle>
          <DialogDescription>You are about to begin preparing this order.</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <p className="text-sm font-medium">By proceeding, you acknowledge:</p>
            <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
              <li>You are committing to prepare and ship this order within the required fulfilment deadline.</li>
              <li>Late shipment may negatively affect your Store Performance Score.</li>
              <li>Repeated violations may result in seller penalties or temporary selling restrictions.</li>
            </ul>
          </div>
          <div className="rounded-xl border bg-muted/40 p-3">
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">FULFILMENT DEADLINE:</p>
            <p className="mt-0.5 text-lg font-semibold tabular-nums">
              {deadlineWorkingDays} Working Day{deadlineWorkingDays === 1 ? "" : "s"}
            </p>
          </div>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy} className="min-h-[44px] sm:min-h-0">
              Cancel
            </Button>
            <Button onClick={confirm} disabled={busy} className="min-h-[44px] gap-2 sm:min-h-0">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Start processing
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- refund dialog

function RefundDialog({ open, onOpenChange, order, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; order: OrderDetail; onDone: () => void }) {
  const refunded = order.refunds.filter((r) => r.status !== "rejected").reduce((s, r) => s + r.amountMinor, 0);
  const refundable = Math.max(0, order.totalMinor - refunded);
  const [amount, setAmount] = useState<number>(refundable);
  const [reason, setReason] = useState("");
  const [restock, setRestock] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
       
      setAmount(Math.max(0, order.totalMinor - order.refunds.filter((r) => r.status !== "rejected").reduce((s, r) => s + r.amountMinor, 0)));
      setReason("");
      setRestock(true);
    }
  }, [open, order]);

  const submit = async () => {
    if (amount <= 0 || amount > refundable) {
      toast.error(`Amount must be between RM 0 and ${formatMinor(refundable)}`);
      return;
    }
    setBusy(true);
    const ok = await runMutation(
      () => apiSend<RefundRequestData>("POST", `/api/store/orders/${order.id}/refund-request`, { amountMinor: amount, reason: reason || null, restock }),
      "Refund requested — an admin will review it"
    );
    setBusy(false);
    if (ok) {
      onOpenChange(false);
      onDone();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Request refund — {order.orderNumber}</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label>Amount (RM)</Label>
            <MoneyInput valueMinor={amount} onChangeMinor={setAmount} />
            <p className="text-xs text-muted-foreground">Refundable balance: {formatMinor(refundable)}</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="refund-reason">Reason</Label>
            <Textarea id="refund-reason" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Damaged in transit, item out of stock…" />
          </div>
          <div className="flex items-center justify-between rounded-xl border p-3">
            <div>
              <p className="text-sm font-medium">Restock items</p>
              <p className="text-xs text-muted-foreground">Return the items to inventory when the refund is processed.</p>
            </div>
            <Switch checked={restock} onCheckedChange={setRestock} aria-label="Restock items" />
          </div>
          <p className="text-xs text-muted-foreground">Requests are reviewed by NOMOFEE admins; the ledger reversal happens on approval.</p>
          <Button onClick={submit} disabled={busy} className="w-full min-h-[44px] gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Undo2 className="h-4 w-4" />} Submit request
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- packing slip

function PackingSlip({ order }: { order: OrderDetail }) {
  return (
    <div className="hidden print:block print:mb-6" aria-hidden>
      <div className="flex items-start justify-between border-b pb-3">
        <div>
          <p className="text-xl font-bold">PACKING SLIP</p>
          <p className="text-sm">{order.orderNumber} · {fmtDateTime(order.createdAt)}</p>
        </div>
        <p className="text-sm font-semibold">NOMOFEE fulfillment</p>
      </div>
      <div className="mt-3 text-sm">
        <p className="font-semibold">Ship to</p>
        <p>{order.customerName}</p>
        <p>{order.shippingAddress.line1}</p>
        <p>{[order.shippingAddress.postcode, order.shippingAddress.city].filter(Boolean).join(" ")}</p>
        <p>{[order.shippingAddress.state, order.shippingAddress.country || "Malaysia"].filter(Boolean).join(", ")}</p>
        <p>{order.customerPhone ?? ""}</p>
      </div>
      <table className="mt-4 w-full text-sm">
        <thead>
          <tr className="border-b text-left">
            <th className="py-1">Item</th>
            <th className="py-1 text-right">Qty</th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((i) => (
            <tr key={i.id} className="border-b">
              <td className="py-1">{i.title}{i.variantLabel ? ` — ${i.variantLabel}` : ""}</td>
              <td className="py-1 text-right">{i.qty}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-xs">Thank you for shopping with us! · Total items: {order.items.reduce((s, i) => s + i.qty, 0)}</p>
    </div>
  );
}
