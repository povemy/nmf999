"use client";

// ============================================================================
// SELLER PRICING PREVIEW PANEL (2026-12-05 business-model refactor, Phase 3).
// Live fee calculator shown whenever a seller enters/edits a product price.
//
// DESIGN CONTRACT (master prompt §6):
//  • Backend is the source of truth — this panel CALLS the debounced preview
//    API (POST /api/store/pricing/preview); it never re-implements fee math.
//  • The seller is entering a PRODUCT price, but the fee applies at
//    SELLER-ORDER level — qty selector (default 1) previews the combined
//    order and the copy says "estimate" clearly.
//  • Effective NOMOFEE platform percentage is displayed SEPARATELY from PSP
//    payment-processing costs (never blended, never labelled profit).
//  • PSP figures are only shown when a reliable provider estimate exists —
//    otherwise an explanatory note (no invented numbers).
//  • Campaign (RM1 Days) banner with savings when active.
// ============================================================================

import { useEffect, useMemo, useState } from "react";
import { Calculator, Info, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { formatMinor, formatBps, formatPermille } from "@/lib/money";
import { apiSend } from "./ui-bits";

type PricingPreviewData = {
  orderSubtotalMinor: number;
  stages: { uptoMinor: number | null; bps: number; portionMinor: number; feeMinor: number }[];
  rawFeeMinor: number;
  minFeeMinor: number;
  minApplied: boolean;
  platformFeeMinor: number;
  effectivePermille: number;
  campaign: { id: string; name: string; description: string | null; feeCapMinor: number; savingsMinor: number; endsAt: string } | null;
  standardFeeMinor: number;
  pspEstimateMinor: number | null;
  pspEstimateAvailable: boolean;
  pspNote: string;
  sellerProceedsBeforePspMinor: number;
  sellerProceedsAfterPspMinor: number | null;
  feeConfigVersion: number | null;
  legacyMode: boolean;
  disclaimer: string;
  bundlingHint: string | null;
};

/** Semantic value colors (2026-12-05): ONE standardized palette —
 *  • fee   → amber  (everything the platform deducts: stage fees, minimum
 *                     adjustment, total platform fee, effective rate)
 *  • earn  → emerald (what the seller keeps: estimated earnings)
 *  • muted → slate   (third-party payment-processing costs, distinct from
 *                     the NOMOFEE fee so the two are never conflated)
 *  • default → neutral foreground (the seller's own price / subtotal).
 *  Matches the seller dashboard convention (amber = commission, emerald = net). */
type RowTone = "default" | "fee" | "earn" | "muted";

const TONE_VALUE: Record<RowTone, string> = {
  default: "",
  fee: "text-amber-700 dark:text-amber-400",
  earn: "text-emerald-700 dark:text-emerald-400",
  muted: "text-slate-500 dark:text-slate-400",
};

function Row({ label, value, strong, hint, tone = "default" }: { label: string; value: string; strong?: boolean; hint?: string; tone?: RowTone }) {
  return (
    <div className="flex items-baseline justify-between gap-2 py-1">
      <span className="text-xs text-muted-foreground" title={hint}>{label}</span>
      <span className={cn("text-sm font-medium tabular-nums", strong && "font-bold", TONE_VALUE[tone])}>{value}</span>
    </div>
  );
}

export function PricingPreviewPanel({ priceMinor, compact }: { priceMinor: number | null; compact?: boolean }) {
  const [qty, setQty] = useState(1);
  const [data, setData] = useState<PricingPreviewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectivePrice = priceMinor && priceMinor > 0 ? Math.floor(priceMinor) : 0;
  const debounceKey = `${effectivePrice}:${qty}`;

  // Debounced live recalculation — every price/qty change re-queries the
  // backend (single source of truth). 350 ms keeps typing responsive.
  useEffect(() => {
    if (effectivePrice <= 0) {
      setData(null);
      setError(null);
      return;
    }
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await apiSend<PricingPreviewData>("POST", "/api/store/pricing/preview", { priceMinor: effectivePrice, qty });
        setData(res);
        setError(null);
      } catch (e) {
        setError((e as Error).message || "Preview unavailable");
      } finally {
        setLoading(false);
      }
    }, 350);
    return () => clearTimeout(timer);
  }, [debounceKey]);

  const stageLines = useMemo(() => {
    if (!data || data.legacyMode) return null;
    return data.stages.filter((s) => s.portionMinor > 0 || s.uptoMinor === null).slice(0, 3);
  }, [data]);

  if (effectivePrice <= 0) {
    return (
      <div className="rounded-xl border border-dashed bg-muted/20 p-3 text-xs text-muted-foreground">
        <p className="flex items-center gap-1.5 font-medium text-muted-foreground">
          <Calculator className="h-3.5 w-3.5" /> Pricing preview
        </p>
        <p className="mt-1">Enter a price to see your NOMOFEE platform fee, effective rate and estimated earnings.</p>
      </div>
    );
  }

  return (
    <div className="rounded-xl border bg-muted/10 p-3 sm:p-4" data-testid="pricing-preview-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-sm font-semibold">
          <Calculator className="h-4 w-4 text-teal-600" /> Pricing preview
          {loading ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-teal-500" aria-label="recalculating" /> : null}
        </p>
        <div className="flex items-center gap-1.5">
          <Label htmlFor="pp-qty" className="text-[11px] text-muted-foreground">Est. quantity</Label>
          <div className="flex items-center gap-1">
            <Button type="button" variant="outline" size="sm" className="h-7 w-7 p-0" aria-label="Decrease quantity" onClick={() => setQty((q) => Math.max(1, q - 1))}>−</Button>
            <Input
              id="pp-qty"
              inputMode="numeric"
              className="h-7 w-14 text-center text-xs"
              value={String(qty)}
              onChange={(e) => setQty(Math.max(1, Math.min(999, Number(e.target.value.replace(/[^0-9]/g, "")) || 1)))}
            />
            <Button type="button" variant="outline" size="sm" className="h-7 w-7 p-0" aria-label="Increase quantity" onClick={() => setQty((q) => Math.min(999, q + 1))}>+</Button>
          </div>
        </div>
      </div>

      {error ? (
        <p className="mt-2 rounded-lg bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</p>
      ) : !data ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      ) : data.legacyMode ? (
        <div className="mt-3 space-y-2">
          <p className="text-xs text-muted-foreground">
            Platform pricing is currently in legacy configuration — the progressive calculator activates when the admin enables progressive platform pricing.
          </p>
          <Row label={`Order subtotal (×${qty})`} value={formatMinor(data.orderSubtotalMinor)} strong />
          {data.pspEstimateAvailable && data.pspEstimateMinor != null ? (
            <Row label="Estimated payment processing (separate)" value={formatMinor(data.pspEstimateMinor)} hint={data.pspNote} />
          ) : (
            <p className="text-[11px] leading-relaxed text-muted-foreground">{data.pspNote}</p>
          )}
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          {/* Campaign banner — RM1 DAYS */}
          {data.campaign ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-2.5 dark:border-amber-900 dark:bg-amber-950/30">
              <p className="flex items-center gap-1.5 text-xs font-semibold text-amber-800 dark:text-amber-400">
                <Sparkles className="h-3.5 w-3.5" /> {data.campaign.name} active
              </p>
              <p className="mt-0.5 text-xs text-amber-800/90 dark:text-amber-400/90">
                Platform fee capped at {formatMinor(data.campaign.feeCapMinor)} — you save {formatMinor(data.campaign.savingsMinor)} on this order. Payment processing is still charged separately.
              </p>
            </div>
          ) : null}

          <div className="divide-y divide-border/60">
            <Row label="Your product price" value={`${formatMinor(effectivePrice)}${qty > 1 ? ` × ${qty}` : ""}`} />
            <Row label="Seller-order subtotal (estimate)" value={formatMinor(data.orderSubtotalMinor)} strong />

            {/* Progressive stage breakdown — fee tone (amber) */}
            {stageLines && stageLines.length > 0 ? (
              <div className="py-1.5">
                {stageLines.map((s, i) => (
                  <div key={i} className="flex items-baseline justify-between gap-2 py-0.5">
                    <span className="text-[11px] text-muted-foreground">
                      {s.uptoMinor == null
                        ? `${formatBps(s.bps)} on ${formatMinor(s.portionMinor)} (above threshold)`
                        : `${formatBps(s.bps)} on ${formatMinor(s.portionMinor)}`}
                    </span>
                    <span className="text-[11px] font-medium tabular-nums text-amber-700 dark:text-amber-400">{formatMinor(s.feeMinor)}</span>
                  </div>
                ))}
                {data.minApplied ? (
                  <div className="mt-1 flex items-baseline justify-between gap-2">
                    <span className="text-[11px] font-medium text-amber-700 dark:text-amber-500">Minimum fee adjustment (min {formatMinor(data.minFeeMinor)} per order)</span>
                    <span className="text-[11px] font-medium tabular-nums text-amber-700 dark:text-amber-500">+{formatMinor(Math.max(0, data.platformFeeMinor - data.rawFeeMinor))}</span>
                  </div>
                ) : null}
              </div>
            ) : null}

            <Row
              label="NOMOFEE platform fee (estimate)"
              value={formatMinor(data.platformFeeMinor)}
              strong
              tone="fee"
              hint="Actual fee is calculated from your final seller-order subtotal at checkout"
            />
            <Row
              label="Effective platform rate"
              value={formatPermille(data.effectivePermille)}
              tone="fee"
              hint="NOMOFEE gross platform fee rate on the seller-order subtotal — before payment processing costs and other operating expenses"
            />
          </div>

          <div className="rounded-lg border bg-background p-2.5">
            <Row label="Your estimated earnings (before payment processing)" value={formatMinor(data.sellerProceedsBeforePspMinor)} strong tone="earn" />
            {data.pspEstimateAvailable && data.pspEstimateMinor != null ? (
              <>
                <Row label="Estimated payment processing (charged by provider)" value={`− ${formatMinor(data.pspEstimateMinor)}`} tone="muted" hint={data.pspNote} />
                <Row label="Your estimated earnings (after processing)" value={formatMinor(data.sellerProceedsAfterPspMinor ?? 0)} strong tone="earn" />
              </>
            ) : null}
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">{data.pspNote}</p>
          </div>

          {!compact ? (
            <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
              <Info className="mt-0.5 h-3 w-3 shrink-0" />
              {data.disclaimer}
            </p>
          ) : null}
          {data.bundlingHint ? (
            <p className="text-[11px] leading-relaxed text-muted-foreground">{data.bundlingHint}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
