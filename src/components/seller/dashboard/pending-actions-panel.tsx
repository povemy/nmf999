"use client";

// ============================================================================
// PENDING ACTIONS PANEL (2026-12-11 dashboard redesign) — replaces the old
// three floating urgency cards with ONE unified white operational panel: a
// dedicated header (teal checklist tile, title + subtitle, "View all") and
// three horizontally organised action sections separated by thin vertical
// dividers. No urgency/"All clear" badges — the counters themselves carry the
// workload. Visual hierarchy: fulfilment gets the restrained red (urgent);
// refunds and product review stay calm teal.
//
// Counters (live from /api/store/dashboard):
//   • Orders to fulfil — unfulfilledPaidOrders (paid/processing orders)
//   • Refund requests — openAfterSalesRequests: BUYER-filed refund/return/
//     exchange requests awaiting the seller's decision (2026-12-11 fix: the
//     old counter only saw seller-filed Refund rows, so buyer requests were
//     invisible — the owner-observed bug).
//   • Cancelled orders — cancelledOrders (2026-12-12 owner request: replaced
//     "Products in review" — cancellations need the seller's eyes far more
//     than the moderation queue; deep-links to Orders > Cancelled).
// Every button deep-links to its real workflow via SellerNav.
// ============================================================================

import { ArrowRight, Ban, CircleAlert, ClipboardList, Package, Undo2, XCircle, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import type { SellerNav } from "../ui-bits";

type PendingCounts = {
  unfulfilledPaidOrders: number;
  openAfterSalesRequests: number;
  cancelledOrders: number;
};

/** One action section. `tone` picks the accent: "red" (urgent fulfilment) or
 *  "teal" (calm queues). The faint supporting visual sits right of the
 *  counter at low prominence, exactly as the reference art-directs it. */
function ActionSection({
  icon: Icon,
  count,
  title,
  description,
  visual: Visual,
  tone,
  actionLabel,
  onAction,
}: {
  icon: LucideIcon;
  count: number;
  title: string;
  description: string;
  visual: LucideIcon;
  tone: "red" | "teal";
  actionLabel: string;
  onAction: () => void;
}) {
  const display = count > 99 ? "99+" : String(count);
  return (
    <div className="flex flex-col gap-3">
      {/* counter row — icon circle + big number + faint supporting visual */}
      <div className="flex items-center gap-3.5">
        <span
          className={cn(
            "flex h-11 w-11 shrink-0 items-center justify-center rounded-full",
            tone === "red" ? "bg-[#FDE3E6] text-[#F0475A]" : "bg-[#DFF5F0] text-teal-600"
          )}
        >
          <Icon className="h-5 w-5" aria-hidden="true" />
        </span>
        <span
          className={cn(
            "text-[32px] font-extrabold leading-none tabular-nums",
            tone === "red" ? "text-[#F0475A]" : "text-[#17233D] dark:text-slate-100"
          )}
        >
          {display}
        </span>
        <Visual
          aria-hidden="true"
          className={cn("ml-auto h-11 w-11 shrink-0", tone === "red" ? "text-rose-200/70" : "text-teal-200/80 dark:text-teal-800/50")}
        />
      </div>

      {/* task identity */}
      <div>
        <p className="text-[15px] font-bold text-[#17233D] dark:text-slate-100">{title}</p>
        <p className="mt-0.5 text-xs leading-snug text-slate-400">{description}</p>
      </div>

      {/* action button — outlined pill, tone-matched */}
      <button
        type="button"
        onClick={onAction}
        aria-label={`${actionLabel} — ${title}`}
        className={cn(
          "mt-auto inline-flex min-h-[38px] w-fit items-center gap-1.5 rounded-full border px-4 py-2 text-xs font-bold transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-offset-2",
          tone === "red"
            ? "border-[#F5B5BD] bg-white text-[#F0475A] hover:bg-[#FDF0F2] focus-visible:ring-rose-400 dark:bg-transparent"
            : "border-[#A9E2DB] bg-white text-teal-700 hover:bg-[#F0FAF8] focus-visible:ring-teal-400 dark:bg-transparent dark:text-teal-300"
        )}
      >
        {actionLabel}
        <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function PendingActionsPanel({
  pending,
  onNavigate,
}: {
  pending: PendingCounts;
  onNavigate: (n: SellerNav) => void;
}) {
  return (
    <section
      aria-label="Pending actions"
      className="rounded-[22px] border border-[#E5EBF2] bg-white p-5 shadow-[0_4px_16px_rgba(30,42,59,0.06)] sm:p-6 dark:border-slate-800 dark:bg-slate-900"
    >
      {/* header — teal checklist tile, title + subtitle, View all link */}
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-gradient text-white shadow-[0_4px_10px_rgba(8,145,178,0.30)]">
          <ClipboardList className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-extrabold leading-tight text-[#17233D] dark:text-slate-100">Pending actions</h2>
          <p className="text-xs text-slate-400">Items that need your attention</p>
        </div>
        <button
          type="button"
          onClick={() => onNavigate({ view: "orders" })}
          className="ml-auto inline-flex min-h-[36px] items-center gap-1 rounded-full px-2 text-xs font-bold text-teal-700 transition-colors hover:bg-teal-50 hover:text-teal-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-400 dark:text-teal-300 dark:hover:bg-teal-950/60"
        >
          View all
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="mt-4 border-t border-[#EEF0F4] dark:border-slate-800" aria-hidden="true" />

      {/* three action sections — equal columns, thin vertical dividers on
          desktop; stacked with horizontal dividers on mobile */}
      <div className="mt-5 grid gap-7 [&>*]:min-w-0 md:grid-cols-3 md:gap-0 md:divide-x md:divide-[#EEF0F4] dark:md:divide-slate-800">
        <div className="md:pr-6">
          <ActionSection
            icon={CircleAlert}
            count={pending.unfulfilledPaidOrders}
            title="Orders to fulfil"
            description="Paid orders waiting for packing & shipping"
            visual={Package}
            tone="red"
            actionLabel="Take action"
            onAction={() => onNavigate({ view: "orders", orderTab: "to_fulfill" })}
          />
        </div>
        <div className="md:px-6">
          <ActionSection
            icon={Undo2}
            count={pending.openAfterSalesRequests}
            title="Refund requests"
            description="Customers waiting on a refund decision"
            visual={Undo2}
            tone="teal"
            actionLabel="View details"
            onAction={() => onNavigate({ view: "orders", orderTab: "returns" })}
          />
        </div>
        <div className="md:pl-6">
          <ActionSection
            icon={XCircle}
            count={pending.cancelledOrders}
            title="Cancelled orders"
            description="Cancelled by buyers or the platform — money returned"
            visual={Ban}
            tone="teal"
            actionLabel="View details"
            onAction={() => onNavigate({ view: "orders", orderTab: "cancelled" })}
          />
        </div>
      </div>
    </section>
  );
}
