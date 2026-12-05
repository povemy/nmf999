"use client";

// ============================================================================
// FEE STAGES VISUAL (2026-12-05) — replaces the flat text phrase
// ("2% on the first RM100, 1% on the next RM400, 0.75% above RM500 — …")
// with the infographic-style progressive-fee explainer: ascending tier bars
// with % badges, minimum-fee banner and worked examples.
//
// DATA CONTRACT: every number rendered here comes from the server terms
// payload (GET /api/store/terms → progressiveStages / progressiveMinFeeMinor /
// progressiveExamples). The worked examples are computed by the SAME shared
// engine as checkout (src/lib/platform-fee.ts) — this component NEVER
// re-implements fee math (single source of truth, per the pricing design
// contract). Stages are generic: any stage count renders correctly.
// ============================================================================

import { BadgePercent } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBps, formatMinor, formatPermille } from "@/lib/money";
import { platformFeePhrase, type PlatformTerms } from "./ui-bits";

/** Minor units → "RM100" (whole) / "RM100.50" — display-only formatting. */
function rm(minor: number): string {
  const units = minor / 100;
  return Number.isInteger(units) ? `RM${units}` : `RM${units.toFixed(2)}`;
}

type StageView = {
  /** Badge rate label, e.g. "2%". */
  rate: string;
  /** "First" | "Next" | "Above". */
  title: string;
  /** Bar amount label, e.g. "RM100" / "RM400" / "RM500". */
  amount: string;
  /** Parenthetical range, e.g. "(up to RM100)" — null on the last stage. */
  sub: string | null;
  /** True for the open-ended top tier (orange treatment in the design). */
  isLast: boolean;
};

/** Build display labels from the server stages — pure label math on integers,
 *  no fee calculation happens here. */
function stageViews(stages: { uptoMinor: number | null; bps: number }[]): StageView[] {
  return stages.map((s, i) => {
    const prev = i === 0 ? 0 : stages[i - 1].uptoMinor ?? 0;
    const isLast = s.uptoMinor == null || i === stages.length - 1;
    if (i === 0) {
      return { rate: formatBps(s.bps), title: "First", amount: rm(s.uptoMinor ?? 0), sub: `(up to ${rm(s.uptoMinor ?? 0)})`, isLast };
    }
    if (isLast) {
      return { rate: formatBps(s.bps), title: "Above", amount: rm(prev), sub: null, isLast };
    }
    return { rate: formatBps(s.bps), title: "Next", amount: rm((s.uptoMinor ?? 0) - prev), sub: `(${rm(prev + 1)} – ${rm(s.uptoMinor ?? 0)})`, isLast };
  });
}

/** Bar fill gradient per tier index — blues deepening left→right, orange for
 *  the open-ended top tier (matches the NOMOFEE fee infographic). */
const BLUE_FILLS = [
  "from-blue-200 to-blue-300 dark:from-blue-400/50 dark:to-blue-500/50",
  "from-blue-300 to-blue-400 dark:from-blue-500/60 dark:to-blue-600/60",
  "from-blue-400 to-blue-500 dark:from-blue-600/70 dark:to-blue-700/70",
];
const ORANGE_FILL = "from-orange-300 to-orange-400 dark:from-orange-400/70 dark:to-orange-500/70";

// ----------------------------------------------------------------------------
// Full infographic card — Seller Dashboard "Platform commission" replacement.
// ----------------------------------------------------------------------------

export function PlatformFeeStagesCard({ terms }: { terms: PlatformTerms | null }) {
  // Loading — keep the dashboard layout stable with a skeleton of the card.
  if (!terms) {
    return (
      <Card className="gap-4 py-5" aria-busy="true" aria-label="Platform fee structure loading">
        <div className="space-y-2 px-5 sm:px-6">
          <Skeleton className="h-5 w-56" />
          <Skeleton className="h-4 w-80 max-w-full" />
        </div>
        <CardContent className="px-5 pb-2 sm:px-6">
          <Skeleton className="h-44 w-full rounded-2xl" />
        </CardContent>
      </Card>
    );
  }

  // Legacy mode (no active progressive config) — honest fallback, no visual
  // tier chart to invent: keep the plain phrase the platform actually runs.
  if (terms.pricingMode !== "progressive" || !terms.progressiveStages?.length) {
    return (
      <Card className="gap-3 py-5">
        <div className="px-5 sm:px-6">
          <p className="flex items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-50 text-orange-600 dark:bg-orange-950/40 dark:text-orange-400">
              <BadgePercent className="h-4 w-4" />
            </span>
            Platform commission
          </p>
          <p className="mt-1.5 text-sm font-medium text-slate-700 dark:text-slate-300">{platformFeePhrase(terms) || "—"}</p>
          <p className="mt-1 text-xs text-muted-foreground">Deducted at payment.</p>
        </div>
      </Card>
    );
  }

  const stages = stageViews(terms.progressiveStages);
  const minFeeMinor = terms.progressiveMinFeeMinor ?? 0;
  const examples = terms.progressiveExamples ?? null;

  return (
    <Card className="gap-4 py-5" aria-label="NOMOFEE progressive platform fee structure">
      {/* header */}
      <div className="px-5 sm:px-6">
        <p className="flex flex-wrap items-center gap-2 text-base font-bold text-slate-900 dark:text-slate-100">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-orange-50 text-orange-600 dark:bg-orange-950/40 dark:text-orange-400">
            <BadgePercent className="h-4 w-4" />
          </span>
          NOMOFEE Progressive Platform Fee
        </p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground sm:text-sm">
          Lower rates as your order value grows — the fee is charged <span className="font-semibold text-slate-700 dark:text-slate-300">once per seller order</span>, never per product.
        </p>
      </div>

      {/* ascending tier bars (with decorative rising arrow on desktop) */}
      <CardContent className="px-5 pb-0 sm:px-6">
        <div className="relative pt-5">
          {/* decorative swoosh — above the bars, hidden on small screens */}
          <svg
            className="pointer-events-none absolute inset-0 hidden h-full w-full text-orange-500/70 sm:block"
            viewBox="0 0 400 120"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <path d="M14 108 C 130 100, 250 70, 358 26" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
            <path d="M334 40 L 360 24 L 356 54" fill="none" stroke="currentColor" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
          </svg>

          <div className="relative flex h-40 items-end gap-2 sm:h-52 sm:gap-4">
            {stages.map((s, i) => {
              const pct = stages.length === 1 ? 100 : 38 + (i * 62) / (stages.length - 1);
              const fill = s.isLast ? ORANGE_FILL : BLUE_FILLS[Math.min(i, BLUE_FILLS.length - 1)];
              return (
                <div key={i} className="relative flex-1" style={{ height: `${pct}%` }}>
                  {/* % badge pill overlapping the bar top */}
                  <span
                    className={`absolute -top-4 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-bold text-white shadow-sm sm:px-3.5 sm:py-1 sm:text-sm ${
                      s.isLast ? "bg-orange-500" : "bg-blue-600"
                    }`}
                  >
                    {s.rate}
                  </span>
                  <div
                    className={`flex h-full flex-col items-center justify-center gap-0.5 rounded-2xl bg-gradient-to-b px-1 ring-1 ring-inset ring-black/5 dark:ring-white/10 ${fill}`}
                  >
                    <p className="text-[11px] font-semibold text-slate-900/80 dark:text-slate-900 sm:text-sm">{s.title}</p>
                    <p className="text-xs font-extrabold text-slate-900 dark:text-slate-900 sm:text-lg">{s.amount}</p>
                    {s.sub ? <p className="hidden text-[10px] text-slate-700/80 dark:text-slate-900/70 sm:block sm:text-[11px]">{s.sub}</p> : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* minimum fee banner */}
        <div className="mt-5 flex items-center gap-3">
          <span className="h-0.5 flex-1 rounded-full bg-orange-300/70 dark:bg-orange-500/30" aria-hidden="true" />
          <span className="rounded-full bg-orange-500 px-3.5 py-1.5 text-[11px] font-bold text-white shadow-sm sm:px-4 sm:text-sm">
            Minimum Fee: {formatMinor(minFeeMinor)} per Order
          </span>
          <span className="h-0.5 flex-1 rounded-full bg-orange-300/70 dark:bg-orange-500/30" aria-hidden="true" />
        </div>
      </CardContent>

      {/* worked examples — server-computed by the shared fee engine */}
      {examples && examples.length > 0 ? (
        <div className="px-5 sm:px-6">
          <div className="grid grid-cols-2 gap-px overflow-hidden rounded-2xl bg-slate-200/80 dark:bg-slate-700/50 sm:grid-cols-4">
            {examples.map((e) => (
              <div key={e.subtotalMinor} className="bg-slate-100 px-2 py-3 text-center dark:bg-slate-800/80">
                <p className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">{rm(e.subtotalMinor)} order</p>
                <p className="mt-0.5 text-lg font-extrabold tabular-nums text-slate-900 dark:text-slate-50 sm:text-2xl">{formatMinor(e.feeMinor)}</p>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">({formatPermille(e.effectivePermille)})</p>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-muted-foreground">Platform fee on the seller-order subtotal — effective rate drops as the order grows.</p>
        </div>
      ) : null}

      <p className="px-5 text-[11px] leading-relaxed text-muted-foreground sm:px-6">
        The platform fee is deducted once per seller order at payment. Payment processing is charged separately by your payment provider — never blended into this fee.
      </p>
    </Card>
  );
}

// ----------------------------------------------------------------------------
// Compact strip — Products page context line (same server data, one row).
// ----------------------------------------------------------------------------

export function FeeStagesStrip({ terms }: { terms: PlatformTerms | null }) {
  if (!terms || terms.pricingMode !== "progressive" || !terms.progressiveStages?.length) return null;
  const stages = stageViews(terms.progressiveStages);
  const minFeeMinor = terms.progressiveMinFeeMinor ?? 0;

  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xl border bg-muted/20 px-3 py-2.5 text-xs">
      <span className="flex shrink-0 items-center gap-1.5 font-bold text-slate-900 dark:text-slate-100">
        <BadgePercent className="h-3.5 w-3.5 text-orange-500" aria-hidden="true" />
        NOMOFEE platform fee
      </span>
      <span className="text-muted-foreground" aria-hidden="true">·</span>
      {stages.map((s, i) => (
        <span
          key={i}
          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 ${
            s.isLast
              ? "bg-orange-50 text-orange-800 dark:bg-orange-950/40 dark:text-orange-300"
              : "bg-blue-50 text-blue-800 dark:bg-blue-950/40 dark:text-blue-300"
          }`}
        >
          <span className="font-bold">{s.rate}</span>
          <span className="text-muted-foreground">{s.title.toLowerCase()} {s.amount}</span>
        </span>
      ))}
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-1 font-semibold text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
        min {formatMinor(minFeeMinor)} per order
      </span>
      <span className="text-muted-foreground">charged once per seller order</span>
    </div>
  );
}
