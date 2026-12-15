"use client";

// ============================================================================
// LOWER DASHBOARD SECTION (2026-12-11 dashboard redesign) — the reference
// design's two-column band: Low stock (left) and Latest orders (right).
// Both share the same card geometry as the rest of the redesign. The low-stock
// rows keep the original threshold logic + quick "+10" restock workflow; the
// orders table keeps row-level deep links into the order detail. On mobile the
// table converts into a readable stacked list instead of squeezing.
// ============================================================================

import { AlertTriangle, Boxes, FileText, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ageOf, formatMinor } from "../ui-bits";
import type { SellerDashboardData } from "@/lib/types/api-contract";

const CARD_SHELL =
  "rounded-2xl border border-[#E5EBF2] bg-white shadow-[0_4px_16px_rgba(30,42,59,0.06)] dark:border-slate-800 dark:bg-slate-900";

type LowStockItem = SellerDashboardData["lowStock"][number];
type LatestOrder = SellerDashboardData["latestOrders"][number];

/** Compact, restrained status pills for the orders table (reference tones:
 *  Paid = mint, Payment Expired = muted grey-blue — no oversized badges). */
const STATUS_PILL: Record<string, { cls: string; label: string }> = {
  paid: { cls: "bg-teal-100 text-teal-700", label: "Paid" },
  payment_pending: { cls: "bg-[#EEF0F4] text-[#5B6172]", label: "Unpaid" },
  payment_expired: { cls: "bg-[#E9EAF2] text-[#5B6172]", label: "Payment Expired" },
  processing: { cls: "bg-[#FFF3D6] text-[#B25E09]", label: "Processing" },
  shipped: { cls: "bg-teal-100 text-teal-700", label: "Shipped" },
  delivered: { cls: "bg-teal-100 text-teal-700", label: "Delivered" },
  received: { cls: "bg-teal-100 text-teal-700", label: "Received" },
  completed: { cls: "bg-teal-100 text-teal-700", label: "Completed" },
  refunding: { cls: "bg-[#FFF3D6] text-[#B25E09]", label: "Refunding" },
  partially_refunded: { cls: "bg-[#E9EAF2] text-[#5B6172]", label: "Partly refunded" },
  refunded: { cls: "bg-[#E9EAF2] text-[#5B6172]", label: "Refunded" },
  cancelled: { cls: "bg-[#FDE3E6] text-[#C13A4E]", label: "Cancelled" },
  closed: { cls: "bg-[#EEF0F4] text-[#5B6172]", label: "Closed" },
};

function StatusPill({ status }: { status: string }) {
  const pill = STATUS_PILL[status] ?? { cls: "bg-[#EEF0F4] text-[#5B6172]", label: status.replace(/_/g, " ") };
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold ${pill.cls}`}>
      {pill.label}
    </span>
  );
}

/** Shared panel header — icon + bold title + teal "View all →" link. */
function PanelHeader({
  icon: Icon,
  title,
  iconClass,
  onViewAll,
}: {
  icon: LucideIcon;
  title: string;
  iconClass: string;
  onViewAll: () => void;
}) {
  return (
    <>
      <div className="flex items-center gap-2.5">
        <Icon className={`h-5 w-5 shrink-0 ${iconClass}`} aria-hidden="true" />
        <h3 className="text-base font-bold text-[#17233D] dark:text-slate-100">{title}</h3>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto h-8 rounded-full text-xs font-bold text-teal-700 hover:bg-teal-50 hover:text-teal-800 dark:text-teal-300 dark:hover:bg-teal-950/60"
          onClick={onViewAll}
        >
          View all →
        </Button>
      </div>
      <div className="mt-3.5 border-t border-[#EEF0F4] dark:border-slate-800" aria-hidden="true" />
    </>
  );
}

export function LowStockPanel({
  items,
  onRestock,
  onViewAll,
}: {
  items: LowStockItem[];
  onRestock: (variantId: string, title: string) => void;
  onViewAll: () => void;
}) {
  return (
    <section aria-label="Low stock" className={`${CARD_SHELL} p-5 sm:p-6`}>
      <PanelHeader icon={AlertTriangle} title="Low stock" iconClass="text-amber-500" onViewAll={onViewAll} />
      <div className="mt-4">
        {items.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-400">Everything is well stocked</p>
        ) : (
          <ul className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {items.map((v) => (
              <li key={v.id} className="flex items-center gap-3 rounded-xl px-1.5 py-1.5 transition-colors hover:bg-[#F5F8FC] dark:hover:bg-slate-800/60">
                {/* thumbnail — original aspect preserved inside a rounded frame */}
                <span className="flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-[#E5EBF2] bg-[#F3F4F7] dark:border-slate-700 dark:bg-slate-800">
                  {v.imageUrl ? (
                    // product thumbnails come from /api/img + local /public — plain <img>, never next/image
                    <img src={v.imageUrl} alt={v.productTitle} loading="lazy" className="h-full w-full object-cover" />
                  ) : (
                    <Boxes className="h-5 w-5 text-slate-300" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-[#17233D] dark:text-slate-100">
                    {v.productTitle}
                    {v.optionValue ? <span className="font-normal text-slate-400"> · {v.optionValue}</span> : null}
                  </p>
                  <p className="text-xs text-slate-400">Threshold: {v.lowStockThreshold}</p>
                </div>
                <span
                  className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold tabular-nums ${
                    v.stock <= 0 ? "bg-[#FDE3E6] text-[#F0475A]" : "bg-[#FFF3D6] text-[#B25E09]"
                  }`}
                >
                  {Math.max(v.stock, 0)} left
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="h-9 w-11 shrink-0 rounded-full border-[#E5EBF2] bg-[#EEF0F4] text-xs font-bold text-[#17233D] hover:border-teal-300 hover:bg-teal-50 hover:text-teal-800 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                  onClick={() => onRestock(v.id, v.productTitle)}
                  aria-label={`Restock ${v.productTitle} by 10 units`}
                >
                  +10
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export function LatestOrdersPanel({
  orders,
  onOpenOrder,
  onViewAll,
}: {
  orders: LatestOrder[];
  onOpenOrder: (orderId: string) => void;
  onViewAll: () => void;
}) {
  return (
    <section aria-label="Latest orders" className={`${CARD_SHELL} p-5 sm:p-6`}>
      <PanelHeader icon={FileText} title="Latest orders" iconClass="text-teal-600" onViewAll={onViewAll} />
      <div className="mt-4">
        {orders.length === 0 ? (
          <p className="py-8 text-center text-sm text-slate-400">No orders yet — share your storefront link to get the first sale!</p>
        ) : (
          <>
            {/* desktop table */}
            <table className="hidden w-full text-sm md:table" aria-label="Latest orders">
              <thead>
                <tr className="border-b border-[#EEF0F4] dark:border-slate-800">
                  {["Order", "Customer", "Status"].map((h) => (
                    <th key={h} className="pb-2.5 text-left text-[11px] font-bold uppercase tracking-wider text-slate-400">
                      {h}
                    </th>
                  ))}
                  <th className="pb-2.5 text-right text-[11px] font-bold uppercase tracking-wider text-slate-400">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F3F7] dark:divide-slate-800">
                {orders.map((o) => (
                  <tr
                    key={o.id}
                    onClick={() => onOpenOrder(o.id)}
                    className="cursor-pointer transition-colors hover:bg-[#F5F8FC] dark:hover:bg-slate-800/60"
                  >
                    <td className="whitespace-nowrap py-3 pr-3">
                      <p className="font-semibold text-[#17233D] dark:text-slate-100">{o.orderNumber}</p>
                      <p className="whitespace-nowrap text-[11px] text-slate-400">
                        {ageOf(o.createdAt)} · {o.itemCount} item{o.itemCount === 1 ? "" : "s"}
                      </p>
                    </td>
                    <td className="max-w-36 truncate py-3 pr-3 text-slate-600 dark:text-slate-300">{o.customerName}</td>
                    <td className="py-3 pr-3">
                      <StatusPill status={o.status} />
                    </td>
                    <td className="whitespace-nowrap py-3 text-right font-semibold tabular-nums text-[#17233D] dark:text-slate-100">
                      {formatMinor(o.totalMinor)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* mobile — readable stacked rows instead of a squeezed table */}
            <ul className="space-y-2 md:hidden">
              {orders.map((o) => (
                <li key={o.id}>
                  <button
                    type="button"
                    onClick={() => onOpenOrder(o.id)}
                    className="w-full rounded-xl border border-[#E5EBF2] bg-white p-3 text-left transition-colors hover:bg-[#F5F8FC] dark:border-slate-800 dark:bg-slate-900 dark:hover:bg-slate-800/60"
                    aria-label={`Open order ${o.orderNumber}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <p className="font-semibold text-[#17233D] dark:text-slate-100">{o.orderNumber}</p>
                      <p className="font-semibold tabular-nums text-[#17233D] dark:text-slate-100">{formatMinor(o.totalMinor)}</p>
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2">
                      <StatusPill status={o.status} />
                      <span className="max-w-32 truncate text-xs text-slate-500 dark:text-slate-400">{o.customerName}</span>
                      <span className="text-[11px] text-slate-400">
                        {ageOf(o.createdAt)} · {o.itemCount} item{o.itemCount === 1 ? "" : "s"}
                      </span>
                    </div>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </section>
  );
}
