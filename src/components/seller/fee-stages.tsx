"use client";

// ============================================================================
// FEE STAGES VISUAL (2026-12-05) — replaces the flat text phrase
// ("2% on the first RM100, 1% on the next RM400, 0.75% above RM500 — …")
// with the infographic-style progressive-fee explainer: ascending tier bars
// with % badges, minimum-fee banner and worked examples.
//
// 2026-12-06 — A/B VIEW TOGGLE (seller request): the card now carries TWO
// complete infographic designs, switchable in-card so the seller can assess
// side-by-side and keep the winner:
//   • "Current"  — the original ascending tier bars + min-fee banner +
//                  worked examples grid (unchanged design).
//   • "New"      — "Fee Journey" (Z's take): an animated inline-SVG scene
//                  (tier staircase descending while value bars climb — the
//                  more you sell, the lower the rate) plus a LIVE fee
//                  explorer: drag the order value, watch the per-tier
//                  breakdown fill. Uses the platform theme palette
//                  (Bubbly Cyan teal ramp + coin amber), self-contained
//                  CSS @keyframes, prefers-reduced-motion respected.
// The chosen view persists in localStorage ("nmf-fee-view").
//
// DATA CONTRACT: every number rendered here comes from the server terms
// payload (GET /api/store/terms → progressiveStages / progressiveMinFeeMinor /
// progressiveExamples). The explorer's live math imports the SHARED pure fee
// engine (src/lib/platform-fee-pure.ts — the exact same integer code the
// checkout money path runs, split out so the client can import it without
// Prisma); this component still NEVER re-implements fee math.
// ============================================================================

import { useEffect, useState } from "react";
import { BadgePercent, BarChart3, Sparkles } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatBps, formatMinor, formatPermille } from "@/lib/money";
import {
  effectiveFeePermille,
  rawProgressiveFeeMinor,
  stagePartsExact,
} from "@/lib/platform-fee-pure";
import { platformFeePhrase, type PlatformTerms } from "./ui-bits";
import { cn } from "@/lib/utils";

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

type FeeView = "current" | "new";
const FEE_VIEW_KEY = "nmf-fee-view";

export function PlatformFeeStagesCard({ terms }: { terms: PlatformTerms | null }) {
  const [view, setView] = useState<FeeView>("current");

  // Restore the seller's last choice after mount (never during SSR render —
  // hydration must match the server's "current" default).
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(FEE_VIEW_KEY);
      if (saved === "new" || saved === "current") setView(saved);
    } catch {
      /* private mode etc. — keep default */
    }
  }, []);

  const switchView = (v: FeeView) => {
    setView(v);
    try {
      window.localStorage.setItem(FEE_VIEW_KEY, v);
    } catch {
      /* non-fatal */
    }
  };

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

  return (
    <Card className="gap-4 py-5" aria-label="NOMOFEE progressive platform fee structure">
      {/* header — title + the A/B view toggle (seller assessment) */}
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 sm:px-6">
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2 text-balance text-base font-bold text-slate-900 dark:text-slate-100">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-orange-50 text-orange-600 dark:bg-orange-950/40 dark:text-orange-400">
              <BadgePercent className="h-4 w-4" />
            </span>
            NOMOFEE Progressive Platform Fee
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground sm:text-sm">
            Lower rates as your order value grows — the fee is charged <span className="font-semibold text-slate-700 dark:text-slate-300">once per seller order</span>, never per product.
          </p>
        </div>
        <div
          role="group"
          aria-label="Infographic view"
          className="flex shrink-0 items-center gap-0.5 rounded-full border border-slate-200/80 bg-slate-100/80 p-0.5 dark:border-slate-700/60 dark:bg-slate-800/60"
        >
          {(
            [
              { id: "current", label: "Current", Icon: BarChart3 },
              { id: "new", label: "New", Icon: Sparkles },
            ] as const
          ).map(({ id, label, Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => switchView(id)}
              aria-pressed={view === id}
              className={cn(
                "flex min-h-[32px] items-center gap-1.5 rounded-full px-3 text-xs font-bold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500",
                view === id
                  ? "bg-white text-teal-700 shadow-sm dark:bg-slate-900 dark:text-teal-300"
                  : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-200",
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {label}
            </button>
          ))}
        </div>
      </div>

      {view === "current" ? (
        <CurrentStagesBody terms={terms} />
      ) : (
        <FeeJourneyBody terms={terms} />
      )}

      <p className="px-5 text-[11px] leading-relaxed text-muted-foreground sm:px-6">
        The platform fee is deducted once per seller order at payment. Payment processing is charged separately by your payment provider — never blended into this fee.
      </p>
    </Card>
  );
}

// ----------------------------------------------------------------------------
// CURRENT VIEW — ascending tier bars, min-fee banner, worked examples
// (the original 2026-12-05 infographic, unchanged — kept verbatim for the
// side-by-side assessment).
// ----------------------------------------------------------------------------

function CurrentStagesBody({ terms }: { terms: PlatformTerms }) {
  const stages = stageViews(terms.progressiveStages!);
  const minFeeMinor = terms.progressiveMinFeeMinor ?? 0;
  const examples = terms.progressiveExamples ?? null;

  return (
    <>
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
    </>
  );
}

// ----------------------------------------------------------------------------
// NEW VIEW — "Fee Journey" (Z's design, 2026-12-06)
// ----------------------------------------------------------------------------
// Animated inline-SVG scene: the tier staircase DESCENDS left→right (rate
// drops) while the order-value bars CLIMB — the two counter-movements are
// the whole story — with a gold coin hopping down the stairs on loop. Below
// it, a live fee explorer: drag the order value and the per-tier breakdown
// fills in real time using the SHARED pure fee engine (same integer code as
// checkout). Theme palette: Bubbly Cyan teal ramp (platform theme) + coin
// amber. Fully generic: any stage count renders correctly.
// ----------------------------------------------------------------------------

/** Teal ramp, deep → bright (early tiers read "heavier", last reads "best").
 *  Backend "Bubbly Cyan" palette hexes (globals.css backend-ui tokens). */
const TEAL_RAMP = ["#115e59", "#0f766e", "#0d9488", "#0891b2", "#00c4b4"];
/** Amber ramp for the ascending value bars (matches the coin gold). */
const AMBER_RAMP = ["#fbbf24", "#f59e0b", "#d97706", "#b45309"];
const ramp = (ramp_: string[], i: number, n: number) =>
  ramp_[n <= 1 ? 0 : Math.min(ramp_.length - 1, Math.round((i * (ramp_.length - 1)) / (n - 1)))];

const FEE_JOURNEY_CSS = `
.nmf-fee-badge{animation:nmf-fee-bob 3s ease-in-out infinite}
.nmf-fee-grow{animation:nmf-fee-grow .7s cubic-bezier(.34,1.56,.64,1) both}
.nmf-fee-coin-g{animation:nmf-fee-coin 4.6s ease-in-out infinite}
.nmf-fee-slider{-webkit-appearance:none;appearance:none;width:100%;height:8px;border-radius:9999px;background:#e2e8f0;outline-offset:4px}
.nmf-fee-slider::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;height:24px;width:24px;border-radius:9999px;background:#ffffff;border:3px solid #0d9488;box-shadow:0 2px 8px rgba(13,148,136,.35);cursor:pointer;transition:transform .15s ease}
.nmf-fee-slider::-webkit-slider-thumb:hover{transform:scale(1.12)}
.nmf-fee-slider::-webkit-slider-thumb:active{transform:scale(1.2)}
.nmf-fee-slider::-moz-range-thumb{height:24px;width:24px;border-radius:9999px;background:#ffffff;border:3px solid #0d9488;box-shadow:0 2px 8px rgba(13,148,136,.35);cursor:pointer}
.nmf-fee-slider:focus-visible{outline:2px solid #0d9488;outline-offset:4px}
@keyframes nmf-fee-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-2.5px)}}
@keyframes nmf-fee-grow{from{transform:scaleY(0)}to{transform:scaleY(1)}}
@keyframes nmf-fee-dash{to{stroke-dashoffset:-24}}
@media (prefers-reduced-motion:reduce){.nmf-fee-viz,.nmf-fee-viz *{animation:none!important}.nmf-fee-slider::-webkit-slider-thumb{transition:none}}
`;

/** Coin travel keyframes generated from the platform positions: appear on the
 *  first platform, hop arc-by-arc down the staircase, roll off the right edge
 *  fading out, then loop. Pure string building — no fee math. */
function coinKeyframes(pts: { x: number; y: number }[]): string {
  const n = pts.length;
  const kf: string[] = [];
  const at = (p: { x: number; y: number }, rot = 0) => `translate(${p.x}px,${p.y}px)${rot ? ` rotate(${rot}deg)` : ""}`;
  kf.push(`0%{transform:${at(pts[0])};opacity:0}`);
  kf.push(`4%{transform:${at(pts[0])};opacity:1}`);
  if (n > 1) {
    const hop = 72 / (n - 1); // hops occupy 4%..76% of the timeline
    for (let i = 1; i < n; i++) {
      const t0 = 4 + hop * (i - 1);
      const a = pts[i - 1];
      const b = pts[i];
      const peak = { x: (a.x + b.x) / 2, y: Math.max(14, Math.min(a.y, b.y) - 22) };
      kf.push(`${(t0 + hop / 2).toFixed(1)}%{transform:${at(peak, 180)};opacity:1}`);
      kf.push(`${(t0 + hop).toFixed(1)}%{transform:${at(b, 360)};opacity:1}`);
    }
  }
  const last = pts[n - 1];
  kf.push(`80%{transform:${at(last)};opacity:1}`);
  kf.push(`93%{transform:translate(${last.x + 72}px,${last.y}px) rotate(360deg);opacity:0}`);
  kf.push(`94%{transform:${at(pts[0])};opacity:0}`);
  kf.push(`100%{transform:${at(pts[0])};opacity:0}`);
  return `@keyframes nmf-fee-coin{${kf.join("")}}`;
}

function FeeJourneyBody({ terms }: { terms: PlatformTerms }) {
  const rawStages = terms.progressiveStages!;
  const views = stageViews(rawStages);
  const minFeeMinor = terms.progressiveMinFeeMinor ?? 0;
  const examples = terms.progressiveExamples ?? [];
  const n = views.length;

  // ---- hero geometry (generic over stage count) --------------------------
  // Layout (VLM-audited): rate + range text live INSIDE the tier platforms
  // (no floating labels to collide with the resting coin); the coin rests
  // 3px above the platform top with extra clearance for the badge bob; the
  // tallest value bar's label clears the lowest platform's bottom.
  const W = 520;
  const H = 240;
  const padX = 44;
  const slot = (W - padX * 2) / n;
  const stepTop = (i: number) => 40 + (i * 66) / Math.max(1, n - 1);
  const STEP_H = 34;
  const cx = (i: number) => padX + i * slot + slot / 2;
  const barBottom = 212;
  const barH = (i: number) => 14 + (i * 32) / Math.max(1, n - 1);
  const barW = Math.min(76, slot - 44);
  const coinPts = views.map((_, i) => ({ x: cx(i), y: stepTop(i) - 14 }));

  // ---- live explorer state (shared pure engine — same code as checkout) --
  const SLIDER_MAX_RM = 2000;
  const [sliderRm, setSliderRm] = useState(() => Math.min(SLIDER_MAX_RM, Math.round((examples[2]?.subtotalMinor ?? 35000) / 100)));
  const subtotalMinor = Math.round(sliderRm * 100);
  const rawFee = rawProgressiveFeeMinor(subtotalMinor, rawStages);
  const parts = stagePartsExact(subtotalMinor, rawStages, rawFee);
  const minApplied = subtotalMinor > 0 && rawFee < minFeeMinor;
  const feeMinor = subtotalMinor > 0 ? Math.max(minFeeMinor, rawFee) : 0;
  const effPermille = effectiveFeePermille(feeMinor, subtotalMinor);
  const boundaries = rawStages.filter((s) => s.uptoMinor != null).map((s) => (s.uptoMinor ?? 0) / 100);

  return (
    <>
      <style>{FEE_JOURNEY_CSS + coinKeyframes(coinPts)}</style>

      {/* ---- animated hero scene ---- */}
      <CardContent className="px-5 pb-0 sm:px-6">
        <svg
          className="nmf-fee-viz w-full"
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`Animated infographic: the platform fee rate steps down tier by tier (${views.map((v) => v.rate).join(" → ")}) while order-value bars climb — the larger the order, the lower the rate.`}
        >
          <defs>
            <pattern id="nmf-fee-dots" width="24" height="24" patternUnits="userSpaceOnUse">
              <circle cx="1.5" cy="1.5" r="1.3" className="fill-slate-200 dark:fill-slate-700" />
            </pattern>
          </defs>
          <rect x="0" y="0" width={W} height={H} fill="url(#nmf-fee-dots)" opacity="0.55" />

          {/* axis hints */}
          <text x="24" y="20" fontSize="10.5" className="fill-slate-400 dark:fill-slate-500" fontWeight="600">
            platform fee rate ↓
          </text>
          <text x={W - 24} y={H - 8} fontSize="10.5" textAnchor="end" className="fill-slate-400 dark:fill-slate-500" fontWeight="600">
            order value →
          </text>

          {/* tier staircase — rate + range INSIDE each platform (badges bob,
              staggered; no floating labels to collide with the coin) */}
          {views.map((s, i) => (
            <g key={i} className="nmf-fee-badge" style={{ animationDelay: `${i * 0.5}s` }}>
              <rect
                x={cx(i) - Math.min(64, slot / 2 - 6)}
                y={stepTop(i)}
                width={Math.min(128, slot - 12)}
                height={STEP_H}
                rx="11"
                fill={ramp(TEAL_RAMP, i, n)}
              />
              <text x={cx(i)} y={stepTop(i) + 15} fontSize="13" textAnchor="middle" fill="#ffffff" fontWeight="800">
                {s.rate}
              </text>
              <text x={cx(i)} y={stepTop(i) + 27} fontSize="9.5" textAnchor="middle" fill="#ffffff" opacity="0.92" fontWeight="600">
                {s.title.toLowerCase()} {s.amount}
                {s.isLast ? "+" : ""}
              </text>
            </g>
          ))}

          {/* the gold coin hopping down the staircase (loop) */}
          <g className="nmf-fee-coin-g">
            <circle r="11" fill="#fcd34d" stroke="#d97706" strokeWidth="2.5" />
            <circle r="6.2" fill="none" stroke="#b45309" strokeWidth="1.8" />
            <line x1="0" y1="-4" x2="0" y2="4" stroke="#b45309" strokeWidth="1.8" strokeLinecap="round" />
          </g>

          {/* order-value bars — climb as the tiers descend (grow-in on mount) */}
          {views.map((s, i) => {
            const h = barH(i);
            const top = barBottom - h;
            return (
              <g key={i}>
                <rect
                  className="nmf-fee-grow"
                  style={{ transformBox: "fill-box", transformOrigin: "50% 100%", animationDelay: `${0.15 + i * 0.15}s` }}
                  x={cx(i) - barW / 2}
                  y={top}
                  width={barW}
                  height={h}
                  rx="4"
                  fill={ramp(AMBER_RAMP, i, n)}
                />
                <text x={cx(i)} y={top - 7} fontSize="10.5" textAnchor="middle" className="fill-amber-700 dark:fill-amber-400" fontWeight="700">
                  {s.amount}
                  {s.isLast ? "+" : ""}
                </text>
              </g>
            );
          })}
          <line x1="24" y1={barBottom} x2={W - 24} y2={barBottom} stroke="#cbd5e1" strokeWidth="2" strokeLinecap="round" className="dark:opacity-40" />
        </svg>
        <p className="mt-1 text-center text-[11px] font-medium text-muted-foreground">
          The bigger the order, the further the coin rolls down — <span className="font-bold text-teal-700 dark:text-teal-300">your rate only ever goes down</span>.
        </p>
      </CardContent>

      {/* ---- live fee explorer ---- */}
      <CardContent className="px-5 pb-0 sm:px-6">
        <div className="rounded-2xl border border-teal-100/80 bg-brand-gradient-soft p-4 sm:p-5 dark:border-teal-800/40">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className="text-xs font-extrabold uppercase tracking-wide text-teal-800 dark:text-teal-300">Fee explorer</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">Drag to your typical order value — the fee is computed live by the same engine checkout uses.</p>
            </div>
            <div className="text-right">
              <p className="text-[11px] font-semibold text-muted-foreground">
                Order {sliderRm === 0 ? "—" : formatMinor(subtotalMinor)}
              </p>
              <p className="text-2xl font-extrabold leading-none tabular-nums text-teal-800 dark:text-teal-200 sm:text-3xl">
                {formatMinor(feeMinor)}
              </p>
              <p className="mt-1 flex items-center justify-end gap-1.5 text-[11px] font-semibold text-muted-foreground">
                effective {subtotalMinor > 0 ? formatPermille(effPermille) : "—"}
                {minApplied ? (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800 dark:bg-amber-950/60 dark:text-amber-300">
                    {formatMinor(minFeeMinor)} minimum applied
                  </span>
                ) : null}
              </p>
            </div>
          </div>

          {/* slider with tier-boundary ticks */}
          <div className="relative mt-5">
            <label htmlFor="nmf-fee-slider" className="sr-only">
              Order value in ringgit — live platform fee explorer
            </label>
            <input
              id="nmf-fee-slider"
              type="range"
              min={0}
              max={SLIDER_MAX_RM}
              step={5}
              value={sliderRm}
              onChange={(e) => setSliderRm(Number(e.target.value))}
              aria-valuetext={`${formatMinor(subtotalMinor)} order, platform fee ${formatMinor(feeMinor)}`}
              className="nmf-fee-slider"
              style={{
                background: `linear-gradient(90deg, #0d9488 0%, #00c4b4 ${(sliderRm / SLIDER_MAX_RM) * 100}%, #e2e8f0 ${(sliderRm / SLIDER_MAX_RM) * 100}%)`,
              }}
            />
            {boundaries.map((b) => (
              <span
                key={b}
                className="pointer-events-none absolute -translate-x-1/2 text-center"
                style={{ left: `${Math.min(96, (b / SLIDER_MAX_RM) * 100)}%`, top: "14px" }}
              >
                <span className="mx-auto block h-2 w-px bg-teal-400/80" aria-hidden="true" />
                <span className="text-[9.5px] font-bold text-teal-700/80 dark:text-teal-400/80">{rm(b * 100)}</span>
              </span>
            ))}
          </div>

          {/* segmented tier bar — each tier's share of the order value */}
          <div className="mt-8 flex h-3 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-slate-700/50" aria-hidden="true">
            {parts.map((p, i) =>
              p.portionMinor > 0 ? (
                <div
                  key={i}
                  className="h-full transition-[width] duration-200 ease-out"
                  style={{ width: `${(p.portionMinor / Math.max(1, subtotalMinor)) * 100}%`, backgroundColor: ramp(TEAL_RAMP, i, n) }}
                />
              ) : null,
            )}
          </div>

          {/* per-tier breakdown — exact integer parts from the shared engine.
              Engine portions are cumulative, so the nonzero parts are always
              the FIRST k stages → parts[i] pairs 1:1 with views[i]. */}
          <ul className="mt-3 space-y-1.5">
            {parts
              .filter((p) => p.portionMinor > 0)
              .map((p, i) => (
                <li key={i} className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="flex min-w-0 items-center gap-1.5 text-slate-600 dark:text-slate-300">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: ramp(TEAL_RAMP, i, n) }} aria-hidden="true" />
                    <span className="truncate">
                      {views[i].title} {rm(p.portionMinor)} @ <span className="font-bold">{views[i].rate}</span>
                    </span>
                  </span>
                  <span className="shrink-0 font-bold tabular-nums text-slate-800 dark:text-slate-100">{formatMinor(p.feeMinor)}</span>
                </li>
              ))}
            {subtotalMinor === 0 ? (
              <li className="py-1 text-center text-xs text-muted-foreground">Drag the slider to see the per-tier breakdown.</li>
            ) : null}
          </ul>
          {subtotalMinor > 0 ? (
            <div className="mt-2 flex items-baseline justify-between gap-2 border-t border-teal-200/70 pt-2 text-sm dark:border-teal-800/50">
              <span className="font-bold text-slate-700 dark:text-slate-200">Platform fee</span>
              <span className="font-extrabold tabular-nums text-teal-800 dark:text-teal-200">{formatMinor(feeMinor)}</span>
            </div>
          ) : null}

          {/* quick picks from the server-computed worked examples */}
          {examples.length > 0 ? (
            <div className="mt-4 flex flex-wrap items-center gap-1.5">
              <span className="text-[10.5px] font-bold uppercase tracking-wide text-muted-foreground">Try</span>
              {examples.map((e) => {
                const v = e.subtotalMinor / 100;
                const active = Math.round(v * 100) === subtotalMinor;
                return (
                  <button
                    key={e.subtotalMinor}
                    type="button"
                    onClick={() => setSliderRm(Math.min(SLIDER_MAX_RM, Math.round(v)))}
                    aria-pressed={active}
                    className={cn(
                      "min-h-[30px] rounded-full border px-2.5 text-[11px] font-bold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500",
                      active
                        ? "border-teal-600 bg-teal-600 text-white shadow-sm"
                        : "border-slate-200 bg-white/80 text-slate-600 hover:border-teal-300 hover:text-teal-800 dark:border-slate-600/60 dark:bg-slate-800/60 dark:text-slate-300 dark:hover:border-teal-500",
                    )}
                  >
                    {rm(e.subtotalMinor)}
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      </CardContent>
    </>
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
