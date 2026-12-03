"use client";
// ============================================================================
// AD-RETARGETING — Seller Centre "Growth & Ads" (workplan T-P1-UI-2).
// Six sections:
//   1. Ad-Readiness list — price-only tier chips (D14) + 7-day funnel counts
//   2. Break-even calculator — CPM/CTR/CVR assumptions + OPTIONAL COGS input
//      (never stored — calculator-only, D14)
//   3. Pixel connection cards — reads the existing /api/store/integrations
//   4. Catalog feed URLs — signed HMAC tokens, copy buttons
//   5. Test event — POST /api/store/growth/test-event, honest preview|sent
//   6. Event translation table — the 6 canonical events × 3 platforms
// All money math runs client-side through the pure tier engine
// (src/lib/ad-events/units.ts) — no server round-trips for the calculator.
// ============================================================================

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { apiSend, useApi, StatusChip, fmtDateTime } from "./ui-bits";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Calculator, Copy, ExternalLink, FlaskConical, Loader2, Plug, Rss, Sparkles } from "lucide-react";
import {
  DEFAULT_CALCULATOR_ASSUMPTIONS,
  computeBreakEven,
  tierDescription,
} from "@/lib/ad-events/units";
import {
  AD_PLATFORMS,
  CANONICAL_EVENT_NAMES,
  PLATFORM_LABELS,
  platformEventName,
  type AdPlatform,
} from "@/lib/ad-events/canonical";
import { formatMinor } from "@/lib/money";

// ——— API payload types (mirrors /api/store/growth/*) —————————————————————

type AdReadinessProduct = {
  id: string;
  title: string;
  slug: string;
  priceMinor: number;
  categoryId: string | null;
  categoryName: string | null;
  commissionPct: number;
  inStock: boolean;
  tier: "A" | "B";
  thresholdMajor: number;
  views7d: number;
  carts7d: number;
};

type AdReadinessData = {
  tier: { enabled: boolean; defaultThresholdMajor: number; categoryThresholdsMajor: Record<string, number> };
  commissionPct: number;
  store: { id: string; slug: string; name: string };
  products: AdReadinessProduct[];
  productsTruncated: boolean;
  feedUrls: { meta: string; tiktok: string; google: string };
  generatedAt: string;
};

type TestEventResult = {
  event: { name: string; eventId: string; product: { id: string; title: string }; valueMinor: number | null };
  providers: {
    provider: AdPlatform;
    scope: "vendor" | "platform";
    pixelId: string | null;
    mode: "preview" | "sent";
    payload: unknown;
    response: string | null;
    status: "preview" | "sent" | "failed";
  }[];
  recentDeliveries: { provider: string; scope: string; eventName: string; status: string; responseSummary: string | null; createdAt: string }[];
};

type IntegrationRow = { provider: string; config: Record<string, unknown>; isEnabled: boolean; updatedAt: string | null };

const PROVIDER_LABEL: Record<string, string> = {
  meta: "Meta",
  tiktok: "TikTok",
  google: "GA4",
};

function TierChip({ tier }: { tier: "A" | "B" }) {
  return (
    <span
      className={
        tier === "A"
          ? "inline-flex h-5 items-center rounded-full bg-emerald-100 px-2 text-[10px] font-semibold uppercase tracking-wide text-emerald-800"
          : "inline-flex h-5 items-center rounded-full bg-amber-100 px-2 text-[10px] font-semibold uppercase tracking-wide text-amber-800"
      }
      title={tierDescription(tier)}
    >
      Tier {tier}
    </span>
  );
}

// ------------------------------------------------------------- section 1+2

function AdReadinessSection({ data }: { data: AdReadinessData }) {
  const [cpm, setCpm] = useState(String(DEFAULT_CALCULATOR_ASSUMPTIONS.cpm));
  const [ctr, setCtr] = useState(String(DEFAULT_CALCULATOR_ASSUMPTIONS.ctr));
  const [cvr, setCvr] = useState(String(DEFAULT_CALCULATOR_ASSUMPTIONS.cvr));
  const [cogs, setCogs] = useState<Record<string, string>>({});

  const assumptions = useMemo(
    () => ({ cpm: Number(cpm) || 0, ctr: Number(ctr) || 0, cvr: Number(cvr) || 0 }),
    [cpm, ctr, cvr],
  );

  const rows = useMemo(
    () =>
      data.products.map((p) => {
        const cogsMinor = cogs[p.id] ? Math.round((Number(cogs[p.id]) || 0) * 100) : null;
        return {
          product: p,
          result: computeBreakEven({
            priceMinor: p.priceMinor,
            commissionPct: p.commissionPct,
            cpm: assumptions.cpm,
            ctr: assumptions.ctr,
            cvr: assumptions.cvr,
            cogsMinor,
          }),
          cogsProvided: cogsMinor != null,
        };
      }),
    [data.products, cogs, assumptions],
  );

  const tierACount = rows.filter((r) => r.product.tier === "A").length;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Sparkles className="h-4 w-4 text-primary" /> Ad-Readiness by price tier
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            {data.tier.enabled
              ? `Tier A = priced at or above RM ${data.tier.defaultThresholdMajor.toFixed(2)} (category overrides apply) — eligible for paid retargeting. Tier B = below the threshold — free channels only (email, push, in-site). Classification is price-only by platform decision; COGS is never stored.`
              : "Tiers are currently disabled platform-wide — every product is classified Tier A."}
          </p>
          <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
            <span>
              {tierACount} Tier A · {rows.length - tierACount} Tier B
            </span>
            {data.productsTruncated ? <span>(first 200 products shown)</span> : null}
          </div>
          <div className="max-h-96 overflow-y-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-muted/95 text-[10px] uppercase tracking-wide text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-3 py-2 font-medium">Product</th>
                  <th className="px-2 py-2 font-medium">Price</th>
                  <th className="px-2 py-2 font-medium">Tier</th>
                  <th className="px-2 py-2 font-medium text-right">Views 7d</th>
                  <th className="px-2 py-2 font-medium text-right">Carts 7d</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ product: p }) => (
                  <tr key={p.id} className="border-t">
                    <td className="max-w-52 truncate px-3 py-2">
                      <span className="block truncate font-medium">{p.title}</span>
                      <span className="block truncate text-[10px] text-muted-foreground">
                        {p.categoryName ?? "Uncategorised"}
                        {!p.inStock ? " · out of stock" : ""}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2">{formatMinor(p.priceMinor)}</td>
                    <td className="px-2 py-2">
                      <TierChip tier={p.tier} />
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">{p.views7d}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{p.carts7d}</td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                      No active products yet — publish products to see their ad-readiness.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Calculator className="h-4 w-4 text-primary" /> Break-even calculator
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Estimate ad cost per sale from your own assumptions (CPM / CTR / CVR), then compare it against the margin
            per product. COGS is optional and stays in this browser — it is never stored on the platform.
          </p>
          <div className="grid grid-cols-3 gap-2">
            <div className="space-y-1">
              <Label htmlFor="be-cpm" className="text-[10px] text-muted-foreground">CPM (RM)</Label>
              <Input id="be-cpm" inputMode="decimal" value={cpm} onChange={(e) => setCpm(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="be-ctr" className="text-[10px] text-muted-foreground">CTR (%)</Label>
              <Input id="be-ctr" inputMode="decimal" value={ctr} onChange={(e) => setCtr(e.target.value)} className="h-9" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="be-cvr" className="text-[10px] text-muted-foreground">CVR (%)</Label>
              <Input id="be-cvr" inputMode="decimal" value={cvr} onChange={(e) => setCvr(e.target.value)} className="h-9" />
            </div>
          </div>
          <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
            <span>
              Ad cost per sale at these assumptions:{" "}
              <span className="font-semibold text-foreground">
                {formatMinor(computeBreakEven({ priceMinor: 0, commissionPct: 0, ...assumptions }).adCostPerSaleMinor)}
              </span>
            </span>
          </div>
          <div className="max-h-96 overflow-y-auto rounded-md border">
            <table className="w-full text-left text-xs">
              <thead className="sticky top-0 bg-muted/95 text-[10px] uppercase tracking-wide text-muted-foreground backdrop-blur">
                <tr>
                  <th className="px-3 py-2 font-medium">Product</th>
                  <th className="px-2 py-2 font-medium text-right">Margin / sale</th>
                  <th className="px-2 py-2 font-medium text-right">Break-even CPA</th>
                  <th className="px-2 py-2 font-medium text-right">Verdict</th>
                  <th className="px-2 py-2 font-medium">COGS (RM, optional)</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ product: p, result, cogsProvided }) => (
                  <tr key={p.id} className="border-t">
                    <td className="max-w-44 truncate px-3 py-2">
                      <span className="block truncate font-medium">{p.title}</span>
                      <span className="block text-[10px] text-muted-foreground">{formatMinor(p.priceMinor)} · {p.commissionPct.toFixed(2)}% fee</span>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">{formatMinor(result.marginMinor)}</td>
                    <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums text-muted-foreground">{formatMinor(result.breakEvenCpaMinor)}</td>
                    <td className="px-2 py-2 text-right">
                      <span
                        className={
                          result.verdict === "ad_ready"
                            ? "text-[10px] font-semibold uppercase text-emerald-700"
                            : "text-[10px] font-semibold uppercase text-rose-700"
                        }
                      >
                        {result.verdict === "ad_ready" ? "Profitable" : "Loses"}
                      </span>
                      {cogsProvided && result.breakEvenPriceMinor != null ? (
                        <span className="block text-[10px] text-muted-foreground">break-even price {formatMinor(result.breakEvenPriceMinor)}</span>
                      ) : null}
                    </td>
                    <td className="px-2 py-2">
                      <Input
                        inputMode="decimal"
                        placeholder="—"
                        value={cogs[p.id] ?? ""}
                        onChange={(e) => setCogs((prev) => ({ ...prev, [p.id]: e.target.value }))}
                        className="h-8 w-20"
                        aria-label={`Optional COGS in RM for ${p.title}`}
                      />
                    </td>
                  </tr>
                ))}
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-muted-foreground">
                      No active products to calculate.
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------- section 3+4

function ConnectionsAndFeedsSection({ data }: { data: AdReadinessData }) {
  const { data: integrations } = useApi<IntegrationRow[]>("/api/store/integrations");

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text.startsWith("http") ? text : `${window.location.origin}${text}`);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Copy failed — select the text manually");
    }
  };

  const adPixels = [
    { provider: "meta_pixel", label: "Meta Pixel", field: "pixelId" },
    { provider: "tiktok_pixel", label: "TikTok Pixel", field: "pixelId" },
    { provider: "ga4", label: "Google Analytics 4", field: "measurementId" },
  ];

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Plug className="h-4 w-4 text-primary" /> Pixel connections
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Pixels are managed in Integrations — enable one there and it powers browser PageView + server-side event
            delivery here. An access token (optional) unlocks real Conversions-API sends; without it everything stays in
            honest preview mode.
          </p>
          <div className="grid gap-2 sm:grid-cols-3">
            {adPixels.map((p) => {
              const row = integrations?.find((i) => i.provider === p.provider);
              const id = row && typeof row.config[p.field] === "string" ? String(row.config[p.field]) : "";
              const hasToken = !!row && !!(row.config.accessToken || row.config.apiSecret);
              return (
                <div key={p.provider} className="rounded-md border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium">{p.label}</span>
                    <StatusChip status={row?.isEnabled && id ? "active" : "inactive"} />
                  </div>
                  <p className="mt-1 truncate text-[10px] text-muted-foreground">{id || "not configured"}</p>
                  <p className="mt-1 text-[10px] text-muted-foreground">
                    {hasToken ? "API token set — real sends enabled" : "no API token — preview mode only"}
                  </p>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <Rss className="h-4 w-4 text-primary" /> Catalog feed URLs
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Paste a feed URL into Meta Catalog / TikTok Catalog / Google Merchant Center (scheduled fetch, refreshes
            daily). Every item carries the same product ID your pixel events use, plus a tier label (
            <code className="rounded bg-muted px-1">custom_label_0</code> = tier-a / tier-b) — build your &ldquo;Ad-ready&rdquo;
            product set on tier-a in the ad manager.
          </p>
          <div className="space-y-2">
            {(
              [
                ["Meta catalog (XML)", data.feedUrls.meta],
                ["TikTok catalog (JSON)", data.feedUrls.tiktok],
                ["Google Merchant (XML)", data.feedUrls.google],
              ] as const
            ).map(([label, url]) => (
              <div key={label} className="flex items-center gap-2">
                <span className="w-40 shrink-0 text-xs font-medium">{label}</span>
                <Input readOnly value={url} className="h-8 flex-1 font-mono text-[10px]" onFocus={(e) => e.currentTarget.select()} />
                <Button variant="outline" size="sm" className="h-8 w-8 p-0" onClick={() => copy(url, label)} aria-label={`Copy ${label} URL`}>
                  <Copy className="h-3.5 w-3.5" />
                </Button>
                <Button variant="outline" size="sm" className="h-8 w-8 p-0" onClick={() => window.open(url, "_blank", "noopener")} aria-label={`Open ${label} feed`}>
                  <ExternalLink className="h-3.5 w-3.5" />
                </Button>
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ------------------------------------------------------------- section 5+6

function TestEventSection() {
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<TestEventResult | null>(null);

  const send = async () => {
    setSending(true);
    setResult(null);
    try {
      const res = await fetch("/api/store/growth/test-event", { method: "POST", headers: { "content-type": "application/json" } });
      const body = (await res.json()) as { data?: TestEventResult; error?: { message?: string } };
      if (!res.ok || body.error) {
        toast.error(body.error?.message ?? "Test event failed");
        return;
      }
      setResult(body.data ?? null);
      toast.success("Test event processed");
    } catch {
      toast.error("Test event failed — network error");
    } finally {
      setSending(false);
    }
  };

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <FlaskConical className="h-4 w-4 text-primary" /> Test event
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-[11px] leading-relaxed text-muted-foreground">
          Builds one real <code className="rounded bg-muted px-1">product_viewed</code> for your newest active product and
          runs it through the full translator. Providers without an API token return the exact payload that WOULD be sent
          (preview) — nothing is faked, nothing is sent.
        </p>
        <Button onClick={send} disabled={sending} className="h-9">
          {sending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          Send test event
        </Button>

        {result ? (
          <div className="space-y-3">
            <div className="rounded-md border bg-muted/40 p-3 text-[11px]">
              <p>
                Event <span className="font-mono">{result.event.name}</span> · id{" "}
                <span className="font-mono text-muted-foreground">{result.event.eventId}</span>
              </p>
              <p className="text-muted-foreground">
                Product: {result.event.product.title}
                {result.event.valueMinor != null ? ` · ${formatMinor(result.event.valueMinor)}` : ""}
              </p>
            </div>
            <div className="space-y-2">
              {result.providers.map((p) => (
                <div key={`${p.provider}-${p.scope}`} className="rounded-md border">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2">
                    <span className="text-xs font-medium">
                      {PROVIDER_LABEL[p.provider] ?? p.provider}{" "}
                      <span className="text-[10px] font-normal text-muted-foreground">({p.scope})</span>
                    </span>
                    <span
                      className={
                        p.mode === "sent"
                          ? "text-[10px] font-semibold uppercase text-emerald-700"
                          : "text-[10px] font-semibold uppercase text-amber-700"
                      }
                    >
                      {p.mode === "sent" ? "sent" : "preview"}
                    </span>
                  </div>
                  <pre className="max-h-56 overflow-auto px-3 py-2 text-[10px] leading-relaxed">
                    {JSON.stringify(p.payload, null, 2)}
                  </pre>
                </div>
              ))}
            </div>
            {result.recentDeliveries.length > 0 ? (
              <div className="rounded-md border">
                <p className="border-b px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  Recent delivery log
                </p>
                <div className="max-h-40 overflow-y-auto">
                  {result.recentDeliveries.map((d, i) => (
                    <div key={i} className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[10px] last:border-b-0">
                      <span className="font-mono">{d.eventName}</span>
                      <span className="text-muted-foreground">
                        {PROVIDER_LABEL[d.provider] ?? d.provider} · {d.scope}
                      </span>
                      <span
                        className={
                          d.status === "sent"
                            ? "font-semibold uppercase text-emerald-700"
                            : d.status === "failed"
                              ? "font-semibold uppercase text-rose-700"
                              : "font-semibold uppercase text-muted-foreground"
                        }
                      >
                        {d.status}
                      </span>
                      <span className="whitespace-nowrap text-muted-foreground">{fmtDateTime(d.createdAt)}</span>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function TranslationTableSection() {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center gap-2 text-sm">
          <Sparkles className="h-4 w-4 text-primary" /> Event translation table
        </CardTitle>
      </CardHeader>
      <CardContent>
        <p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
          The 6 canonical shopper events (platform decision D2) and how each ad platform receives them. Server-side
          delivery uses a stable event_id per event, so browser and server copies deduplicate on the platform side.
        </p>
        <div className="overflow-x-auto rounded-md border">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/95 text-[10px] uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-3 py-2 font-medium">Canonical event</th>
                {AD_PLATFORMS.map((p) => (
                  <th key={p} className="px-3 py-2 font-medium">{PLATFORM_LABELS[p]}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {CANONICAL_EVENT_NAMES.map((name) => (
                <tr key={name} className="border-t">
                  <td className="whitespace-nowrap px-3 py-2 font-mono text-[11px]">{name}</td>
                  {AD_PLATFORMS.map((p) => (
                    <td key={p} className="whitespace-nowrap px-3 py-2 font-mono text-[11px] text-muted-foreground">
                      {platformEventName(p, name)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------- page shell

export default function SellerGrowth() {
  const { data, loading, error } = useApi<AdReadinessData>("/api/store/growth/ad-readiness");

  if (loading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-64 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (error || !data) {
    return (
      <Card>
        <CardContent className="py-8 text-center text-sm text-muted-foreground">
          Could not load ad-readiness data: {error ?? "unknown error"}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-base font-semibold">Growth &amp; Ads</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Ad-readiness tiers, break-even math, pixel connections, catalog feeds and server-side retargeting events for{" "}
          {data.store.name}.
        </p>
      </div>
      <AdReadinessSection data={data} />
      <ConnectionsAndFeedsSection data={data} />
      <TestEventSection />
      <TranslationTableSection />
      <p className="pb-2 text-center text-[10px] text-muted-foreground">
        Generated {fmtDateTime(data.generatedAt)} · prices are the lowest active variant per product
      </p>
    </div>
  );
}
