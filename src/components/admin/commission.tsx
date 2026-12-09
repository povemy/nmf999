"use client";

// ============================================================================
// FEE SIMULATOR (FIN-04) — the retained piece of the former Commission tab.
// ----------------------------------------------------------------------------
// The 2026-12-11 fee consolidation moved the Commission (Legacy) surfaces into
// the unified Platform Fees console (src/components/admin/platform-fees.tsx):
//   • Settings   → Legacy & Audit tab (rates read-only, settlement policy live)
//   • Reports    → Reports & Exports tab (ledger-truth analytics + exports)
// This file keeps the full-resolution what-if simulator, mounted embedded in
// the console's Legacy & Audit tab. It runs the SAME engine as checkout
// (POST /api/admin/commission/simulate → computeOrderCommissions) and shows
// which rule chain (progressive config vs legacy overrides) would price a
// hypothetical line. Pure what-if — nothing is persisted.
// ============================================================================

import { useEffect, useMemo, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";
import { toMinor, formatMinor, formatPermille } from "@/lib/money";
import { cn } from "@/lib/utils";
import { apiSend, useApi, useDebounced } from "./use-api";
import { EmptyState, PageHeader, TONE_CLASS } from "./ui-bits";
import type {
  AdminCategoryNode,
  AdminSellersData,
  SimulateBody,
  SimulateData,
} from "@/lib/types/api-contract";

/** Flexible view over the simulator trace — shape depends on pricing mode
 *  (legacy rule chain vs progressive engine, 2026-12-05 refactor). */
type SimTrace = Partial<{
  rule_source: string; source_id: string; holiday_id: string;
  percent: number; base: number; percent_part: number; fixed_fee_allocated: number;
  discount_allocated: number; shipping_allocated: number;
  affiliate_rate_bps: number; affiliate_base: number; affiliate_pool: number; flags: string[];
  pricing_mode: string; fee_config_version: number; order_eligible_base: number;
  order_fee_minor: number; standard_fee_minor: number; min_fee_minor: number; min_fee_applied: boolean;
  effective_bps: number; effective_permille: number;
  /** legacy pre-integer-audit snapshots only (float — display fallback) */
  effective_percent: number;
  campaign_name: string | null; campaign_savings_minor: number;
}>;
const asTrace = (t: SimulateData["trace"] | undefined): SimTrace => (t ?? {}) as SimTrace;

/* ---------------------------------------------------------------- FIN-04 */

export function SimulatorView({ embedded = false }: { embedded?: boolean }) {
  const [price, setPrice] = useState("89.90");
  const [qty, setQty] = useState("1");
  const [discount, setDiscount] = useState("0");
  const [shipping, setShipping] = useState("0");
  const [categoryId, setCategoryId] = useState("none");
  const [sellerId, setSellerId] = useState("none");

  const cats = useApi<AdminCategoryNode[]>("/api/admin/categories");
  const sellers = useApi<AdminSellersData[]>("/api/admin/sellers?size=100");

  const body: SimulateBody = useMemo(
    () => ({
      priceMinor: toMinor(price || "0"),
      qty: Math.max(1, Number(qty || "1")),
      discountMinor: toMinor(discount || "0"),
      shippingMinor: toMinor(shipping || "0"),
      categoryId: categoryId === "none" ? null : categoryId,
      sellerId: sellerId === "none" ? null : sellerId,
      productId: null,
    }),
    [price, qty, discount, shipping, categoryId, sellerId]
  );
  const debouncedBody = useDebounced(JSON.stringify(body), 450);

  const [result, setResult] = useState<SimulateData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      setRunning(true);
      setErr(null);
      try {
        const res = await apiSend<SimulateData>("/api/admin/commission/simulate", "POST", JSON.parse(debouncedBody) as SimulateBody);
        if (!cancelled) setResult(res);
      } catch (e) {
        if (!cancelled) {
          setResult(null);
          setErr(e instanceof Error ? e.message : "Simulation failed");
        }
      } finally {
        if (!cancelled) setRunning(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [debouncedBody]);

  return (
    <div className="space-y-4">
      {/* `embedded` — mounted inside the unified Platform Fees console's
          Legacy tab (2026-12-11 consolidation): the SectionCard above
          carries the title. */}
      {!embedded ? <PageHeader title="Commission Simulator" description="Pure what-if tool — nothing is persisted." /> : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card className="py-0">
          <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
            <CardTitle className="text-base">Inputs</CardTitle>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-3 p-4 pt-0 sm:p-6 sm:pt-0">
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Price (RM)</Label><Input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} className="min-h-[44px]" /></div>
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Qty</Label><Input inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} className="min-h-[44px]" /></div>
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Discount (RM)</Label><Input inputMode="decimal" value={discount} onChange={(e) => setDiscount(e.target.value)} className="min-h-[44px]" /></div>
            <div className="space-y-1"><Label className="text-xs text-muted-foreground">Shipping (RM)</Label><Input inputMode="decimal" value={shipping} onChange={(e) => setShipping(e.target.value)} className="min-h-[44px]" /></div>
            <div className="col-span-2 space-y-1">
              <Label className="text-xs text-muted-foreground">Category</Label>
              <Select value={categoryId} onValueChange={setCategoryId}>
                <SelectTrigger className="min-h-[44px]" aria-label="Category"><SelectValue placeholder="Any" /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value="none">— any —</SelectItem>
                  {(cats.data ?? []).map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="col-span-2 space-y-1">
              <Label className="text-xs text-muted-foreground">Seller</Label>
              <Select value={sellerId} onValueChange={setSellerId}>
                <SelectTrigger className="min-h-[44px]" aria-label="Seller"><SelectValue placeholder="Any" /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value="none">— any —</SelectItem>
                  {(sellers.data ?? []).map((s) => <SelectItem key={s.id} value={s.id}>{s.displayName}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
          </CardContent>
        </Card>

        <Card className="py-0">
          <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
            <CardTitle className="flex items-center gap-2 text-base">
              Results
              {running ? <span className="h-2 w-2 animate-pulse rounded-full bg-teal-500" aria-label="computing" /> : null}
            </CardTitle>
          </CardHeader>
          <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
            {err ? (
              <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">{err}</div>
            ) : result ? (
              <div className="space-y-4">
                <div className="grid grid-cols-3 gap-3 text-center">
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Commission</p>
                    <p className="mt-1 text-base font-bold text-teal-700 dark:text-teal-400 sm:text-lg">{formatMinor(result.commissionMinor)}</p>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Seller net</p>
                    <p className="mt-1 text-base font-bold text-emerald-700 dark:text-emerald-400 sm:text-lg">{formatMinor(result.sellerNetMinor)}</p>
                  </div>
                  <div className="rounded-lg border bg-muted/30 p-3">
                    <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Hold</p>
                    <p className="mt-1 text-base font-bold sm:text-lg">{result.holdDays}d</p>
                  </div>
                </div>

                <div>
                  <p className="mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Rule trace</p>
                  {(() => {
                    const trace = asTrace(result.trace);
                    const progressive = trace.pricing_mode === "progressive";
                    return (
                  <div className="overflow-hidden rounded-lg border">
                    <Table>
                      <TableBody>
                        {progressive ? (
                          <>
                            <SimRow k="pricing_mode" v="progressive" chip />
                            <SimRow k="fee_config_version" v={trace.fee_config_version != null ? `v${trace.fee_config_version}` : undefined} />
                            <SimRow k="order_eligible_base" v={trace.order_eligible_base != null ? formatMinor(trace.order_eligible_base) : undefined} />
                            <SimRow k="order_fee_minor" v={trace.order_fee_minor != null ? formatMinor(trace.order_fee_minor) : undefined} />
                            <SimRow k="standard_fee_minor (before campaign)" v={trace.standard_fee_minor != null ? formatMinor(trace.standard_fee_minor) : undefined} />
                            <SimRow k="min_fee_minor" v={trace.min_fee_minor != null ? formatMinor(trace.min_fee_minor) : undefined} />
                            <SimRow k="effective_bps" v={trace.effective_bps != null ? `${trace.effective_bps} bps` : undefined} />
                            <SimRow
                              k="effective_permille"
                              v={
                                trace.effective_permille != null
                                  ? formatPermille(trace.effective_permille)
                                  : trace.effective_percent != null
                                    ? `${trace.effective_percent.toFixed(3)}% (legacy snapshot)`
                                    : undefined
                              }
                            />
                            {trace.campaign_name ? <SimRow k="campaign" v={`${trace.campaign_name} (save ${formatMinor(trace.campaign_savings_minor ?? 0)})`} /> : null}
                          </>
                        ) : (
                          <>
                            <SimRow k="rule_source" v={trace.rule_source} chip />
                            <SimRow k="percent" v={trace.percent != null ? `${trace.percent}%` : undefined} />
                            <SimRow k="base" v={trace.base != null ? formatMinor(trace.base) : undefined} />
                            <SimRow k="percent_part" v={trace.percent_part != null ? formatMinor(trace.percent_part) : undefined} />
                            <SimRow k="fixed_fee_allocated" v={trace.fixed_fee_allocated != null ? formatMinor(trace.fixed_fee_allocated) : undefined} />
                            <SimRow k="discount_allocated" v={trace.discount_allocated != null ? formatMinor(trace.discount_allocated) : undefined} />
                            <SimRow k="shipping_allocated" v={trace.shipping_allocated != null ? formatMinor(trace.shipping_allocated) : undefined} />
                          </>
                        )}
                        <SimRow k="flags" v={trace.flags?.length ? trace.flags.join(", ") : undefined} />
                      </TableBody>
                    </Table>
                  </div>
                    );
                  })()}
                </div>
              </div>
            ) : (
              <EmptyState title="Adjust inputs" hint="The simulator recomputes as you type." />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function SimRow({ k, v, chip }: { k: string; v?: string; chip?: boolean }) {
  return (
    <TableRow>
      <TableCell className="w-44 font-mono text-xs text-muted-foreground">{k}</TableCell>
      <TableCell>
        {v ? (
          chip ? (
            <Badge variant="outline" className={cn(TONE_CLASS.teal, "capitalize")}>{v.replace(/_/g, " ")}</Badge>
          ) : (
            <span className="text-sm tabular-nums">{v}</span>
          )
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        )}
      </TableCell>
    </TableRow>
  );
}
