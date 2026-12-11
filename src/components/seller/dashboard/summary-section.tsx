"use client";

// ============================================================================
// SALES SUMMARY + E-WALLET SECTION (2026-12-11 dashboard redesign) — the
// reference design's three-column band: two identical white period panels
// (Today / Last 7 days: Orders | Revenue with a thin vertical divider, then a
// footer row Commission paid (amber) | Net to you (teal)) plus the distinctive
// teal-gradient e-wallet panel. All three share one height and align on the
// same grid. Every number stays wired to /api/store/dashboard's live payload.
// ============================================================================

import { ArrowUpRight, CalendarDays, ChevronRight, Coins, TrendingUp, Wallet, type LucideIcon } from "lucide-react";
import { formatMinor } from "../ui-bits";
import type { SellerDashboardCard } from "@/lib/types/api-contract";

const CARD_SHELL =
  "rounded-2xl border border-[#E5EBF2] bg-white shadow-[0_4px_16px_rgba(30,42,59,0.06)] dark:border-slate-800 dark:bg-slate-900";

/** One period panel — Today and Last 7 days share this exact structure (the
 *  reference demands two visually identical components, not two designs). */
function PeriodPanel({
  label,
  icon: Icon,
  card,
  onOpen,
}: {
  label: string;
  icon: LucideIcon;
  card: SellerDashboardCard;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`${label} summary — open insights`}
      className={`group flex min-h-[230px] w-full flex-col p-5 text-left transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[0_8px_24px_rgba(30,42,59,0.10)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-2 ${CARD_SHELL}`}
    >
      {/* header — icon tile + title + chevron */}
      <div className="flex items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-[#DFF5F0] text-teal-600 dark:bg-teal-950 dark:text-teal-300">
          <Icon className="h-[18px] w-[18px]" aria-hidden="true" />
        </span>
        <span className="text-base font-bold text-[#17233D] dark:text-slate-100">{label}</span>
        <ChevronRight
          className="ml-auto h-4 w-4 text-slate-300 transition-transform group-hover:translate-x-0.5 group-hover:text-slate-400"
          aria-hidden="true"
        />
      </div>

      {/* main statistics — Orders | Revenue split by a thin vertical divider */}
      <div className="mt-5 grid flex-1 grid-cols-2">
        <div className="flex flex-col justify-center pr-4">
          <p className="text-xs font-medium text-slate-400">Orders</p>
          <p className="mt-1 text-[26px] font-extrabold leading-none tabular-nums text-[#17233D] dark:text-slate-100">
            {card.orders}
          </p>
        </div>
        <div className="flex flex-col justify-center border-l border-[#EEF0F4] pl-4 dark:border-slate-800">
          <p className="text-xs font-medium text-slate-400">Revenue</p>
          <p className="mt-1 text-[26px] font-extrabold leading-none tabular-nums text-[#17233D] dark:text-slate-100">
            {formatMinor(card.revenueMinor)}
          </p>
        </div>
      </div>

      {/* financial breakdown — Commission paid (amber) | Net to you (teal) */}
      <div className="mt-4 grid grid-cols-2 border-t border-[#EEF0F4] pt-3.5 dark:border-slate-800">
        <div className="flex items-center gap-2.5 pr-3">
          <Coins className="h-[18px] w-[18px] shrink-0 text-amber-500" aria-hidden="true" />
          <div className="min-w-0">
            <p className="truncate text-[11px] text-slate-400">Commission paid</p>
            <p className="text-sm font-bold tabular-nums text-amber-500">−{formatMinor(card.commissionMinor)}</p>
          </div>
        </div>
        <div className="flex items-center gap-2.5 border-l border-[#EEF0F4] pl-3 dark:border-slate-800">
          <Wallet className="h-[18px] w-[18px] shrink-0 text-teal-600" aria-hidden="true" />
          <div className="min-w-0">
            <p className="truncate text-[11px] text-slate-400">Net to you</p>
            <p className="text-sm font-bold tabular-nums text-teal-600">{formatMinor(card.netMinor)}</p>
          </div>
        </div>
      </div>
    </button>
  );
}

/** The e-wallet panel — full teal gradient, white typography, subtle tonal
 *  blobs. The available balance is the dominant element; the pending pill and
 *  release copy sit beneath it. Clicking anywhere opens Wallet & Payouts. */
function AvailableWalletPanel({
  availableMinor,
  pendingMinor,
  holdCopy,
  onOpen,
}: {
  availableMinor: number;
  pendingMinor: number;
  holdCopy: string;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={`Available e-wallet ${formatMinor(availableMinor)} — open wallet`}
      className="relative flex min-h-[230px] w-full flex-col overflow-hidden rounded-[20px] bg-gradient-to-br from-[#1BC2AE] via-[#14B8A6] to-[#0E9C8F] p-5 text-left text-white shadow-[0_8px_24px_rgba(14,156,143,0.28)] transition-all duration-200 hover:-translate-y-0.5 hover:shadow-[0_12px_30px_rgba(14,156,143,0.38)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-300 focus-visible:ring-offset-2"
    >
      {/* subtle abstract tonal shapes (kept decorative-only, aria-hidden) */}
      <span aria-hidden="true" className="pointer-events-none absolute -right-10 -top-14 h-40 w-40 rounded-full bg-white/10 blur-2xl" />
      <span aria-hidden="true" className="pointer-events-none absolute -left-10 -bottom-16 h-44 w-44 rounded-full bg-[#5EEAD4]/20 blur-2xl" />

      {/* header — wallet tile + label + circular arrow */}
      <span className="relative flex items-center gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] bg-white/15">
          <Wallet className="h-[18px] w-[18px]" aria-hidden="true" />
        </span>
        <span className="text-sm font-semibold text-white/95">Available e-wallet</span>
        <span
          aria-hidden="true"
          className="ml-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-white/20 transition-colors group-hover:bg-white/30"
        >
          <ArrowUpRight className="h-4 w-4" />
        </span>
      </span>

      {/* the balance IS the panel */}
      <span className="relative my-auto block pt-4 text-[34px] font-extrabold leading-none tracking-tight tabular-nums">
        {formatMinor(availableMinor)}
      </span>

      {/* footer — pending pill + release copy */}
      <span className="relative flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-white/20 px-2.5 py-1 text-[11px] font-bold tabular-nums text-white">
          {formatMinor(pendingMinor)} pending
        </span>
        <span className="text-xs font-medium text-white/80">released {holdCopy}</span>
      </span>
    </button>
  );
}

export function SellerSummarySection({
  cards,
  wallet,
  holdCopy,
  onOpenInsights,
  onOpenWallet,
}: {
  cards: { today: SellerDashboardCard; "7d": SellerDashboardCard };
  wallet: { availableMinor: number; pendingMinor: number };
  holdCopy: string;
  onOpenInsights: () => void;
  onOpenWallet: () => void;
}) {
  return (
    <section aria-label="Sales summary" className="grid gap-4 [&>*]:min-w-0 md:grid-cols-3">
      <PeriodPanel label="Today" icon={CalendarDays} card={cards.today} onOpen={onOpenInsights} />
      <PeriodPanel label="Last 7 days" icon={TrendingUp} card={cards["7d"]} onOpen={onOpenInsights} />
      <AvailableWalletPanel
        availableMinor={wallet.availableMinor}
        pendingMinor={wallet.pendingMinor}
        holdCopy={holdCopy}
        onOpen={onOpenWallet}
      />
    </section>
  );
}
