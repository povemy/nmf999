"use client";

// ============================================================================
// ADMIN PRICING CONSOLE (2026-12-05 business-model refactor, Phase 6).
// Four tabs:
//  1. Progressive Pricing — versioned PlatformFeeConfig list, create + activate
//  2. RM1 Days Campaigns — FeeCampaign CRUD (Black Friday / 11.11 / 12.12 …)
//  3. PSP Estimates — admin-configured provider rate estimates (display-only)
//  4. Revenue Summary — platform fee revenue vs PSP pass-through vs net
// Backend is the source of truth; every mutation is audited server-side.
// ============================================================================

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { BadgeCheck, Banknote, CalendarClock, Layers, Plus, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatMinor, toMinor, formatBps, percentStrToBps } from "@/lib/money";
import { apiSend, useApi } from "./use-api";
import { EmptyState, ErrorState, Money, PageHeader, TONE_CLASS, fmtDT } from "./ui-bits";

type FeeStage = { uptoMinor: number | null; bps: number };
type FeeConfigRow = {
  id: string; version: number; name: string; stages: FeeStage[]; minFeeMinor: number;
  isActive: boolean; effectiveFrom: string; effectiveTo: string | null; createdByEmail: string | null; note: string | null; createdAt: string;
};
type FeeConfigsData = { configs: FeeConfigRow[]; ordersByVersion: { version: number | null; orderCount: number }[] };
type CampaignRow = {
  id: string; name: string; description: string | null; startsAt: string; endsAt: string; timezone: string;
  feeCapMinor: number; sellerGroup: string; sellerIds: string[]; categoryIds: string[]; status: string; isActive: boolean;
  createdByEmail: string | null; createdAt: string;
  report: { qualifyingOrders: number; platformFeesChargedMinor: number; totalSavingsMinor: number } | null;
};
type CampaignsData = { campaigns: CampaignRow[]; now: string };
type PspScheduleData = {
  schedule: { methods: Record<string, { bps: number; fixedMinor: number }>; default: { bps: number; fixedMinor: number } | null; note?: string };
  methodOptions: { key: string; label: string }[];
};
type RevenueSummaryData = {
  days: number; periodFrom: string; periodTo: string;
  activeConfig: { version: number; name: string; phrase: string; minFeeMinor: number; stages: FeeStage[] } | null;
  summary: {
    platformFeeRevenueMinor: number; feeReversalsMinor: number; netPlatformFeeMinor: number;
    pspChargesBookedMinor: number; netTransactionContributionMinor: number; campaignDiscountsMinor: number;
  };
  pspSeparationNote: string;
  ordersByFeeVersion: { version: number | null; orderCount: number; subtotalMinor: number }[];
};

function stagePhrase(stages: FeeStage[]): string {
  return stages
    .map((s, i) => {
      if (i === 0) return `${formatBps(s.bps)} ≤ RM${((s.uptoMinor ?? 0) / 100).toFixed(0)}`;
      if (s.uptoMinor == null) return `${formatBps(s.bps)} above`;
      return `${formatBps(s.bps)} ≤ RM${((s.uptoMinor ?? 0) / 100).toFixed(0)}`;
    })
    .join(" · ");
}

/** User-typed percent string → integer bps with a friendly error (never silent rounding). */
function requireBps(label: string, input: string): number {
  const bps = percentStrToBps(input);
  if (bps == null) throw new Error(`${label}: "${input}" is not a valid percent with at most 2 decimals (e.g. 2 or 0.75)`);
  return bps;
}

/* ------------------------------------------------------------ configs tab */

function ConfigsTab() {
  const list = useApi<FeeConfigsData>("/api/admin/fee-configs");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: "Launch progressive pricing",
    s1Percent: "2", s1Upto: "100",
    s2Percent: "1", s2Upto: "500",
    s3Percent: "0.75",
    minFee: "1.00",
    note: "",
  });

  const create = async () => {
    setBusy(true);
    try {
      // Percent inputs are parsed to INTEGER basis points client-side and
      // sent as integers — the API stores and computes bps only (no floats).
      const stages: FeeStage[] = [
        { uptoMinor: toMinor(form.s1Upto), bps: requireBps("Stage 1 rate", form.s1Percent) },
        { uptoMinor: toMinor(form.s2Upto), bps: requireBps("Stage 2 rate", form.s2Percent) },
        { uptoMinor: null, bps: requireBps("Stage 3 rate", form.s3Percent) },
      ];
      await apiSend("/api/admin/fee-configs", "POST", {
        name: form.name.trim() || "Progressive pricing",
        stages,
        minFeeMinor: toMinor(form.minFee),
        note: form.note.trim() || null,
      });
      toast.success("Fee config version created — activate it to make it live");
      setOpen(false);
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to create config");
    } finally {
      setBusy(false);
    }
  };

  const activate = async (id: string) => {
    try {
      await apiSend(`/api/admin/fee-configs/${id}/activate`, "POST");
      toast.success("Fee config activated — new orders are priced under this version");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Activation failed");
    }
  };

  const ordersBy = new Map((list.data?.ordersByVersion ?? []).map((v) => [v.version, v.orderCount]));

  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <CardTitle className="flex items-center gap-2 text-base">
          <Layers className="h-4 w-4" /> Progressive platform pricing
        </CardTitle>
        <CardDescription>
          Versioned pricing — every order keeps the configuration it was priced under. Activation swaps new orders to the selected version; history is immutable.
        </CardDescription>
        <div className="flex justify-end">
          <Button size="sm" className="gap-1.5" onClick={() => setOpen(true)}>
            <Plus className="h-3.5 w-3.5" /> New version
          </Button>
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
        {list.error ? (
          <ErrorState message={list.error} onRetry={list.refetch} />
        ) : !list.data ? (
          <EmptyState title="No pricing versions yet" hint="Create the launch progressive config: 2% first RM100, 1% next RM400, 0.75% above, minimum RM1 per seller order." />
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Version</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Stages</TableHead>
                  <TableHead>Min fee</TableHead>
                  <TableHead>Orders priced</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.configs.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="font-medium">v{c.version}</TableCell>
                    <TableCell>
                      <p className="font-medium">{c.name}</p>
                      {c.note ? <p className="text-xs text-muted-foreground">{c.note}</p> : null}
                      <p className="text-[11px] text-muted-foreground">by {c.createdByEmail ?? "—"} · {fmtDT(c.createdAt)}</p>
                    </TableCell>
                    <TableCell className="text-xs">{stagePhrase(c.stages)}</TableCell>
                    <TableCell><Money minor={c.minFeeMinor} /></TableCell>
                    <TableCell>{ordersBy.get(c.version) ?? 0}</TableCell>
                    <TableCell>
                      {c.isActive ? (
                        <Badge className={TONE_CLASS.teal}><BadgeCheck className="mr-1 h-3 w-3" /> active</Badge>
                      ) : (
                        <Badge variant="outline">inactive</Badge>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      {!c.isActive ? (
                        <Button size="sm" variant="outline" onClick={() => activate(c.id)}>Activate</Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">live</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>New progressive pricing version</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Version name</Label>
              <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              <div className="space-y-1">
                <Label className="text-[11px]">Stage 1 %</Label>
                <Input inputMode="decimal" value={form.s1Percent} onChange={(e) => setForm((f) => ({ ...f, s1Percent: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">up to RM</Label>
                <Input inputMode="decimal" value={form.s1Upto} onChange={(e) => setForm((f) => ({ ...f, s1Upto: e.target.value }))} />
              </div>
              <div />
              <div className="space-y-1">
                <Label className="text-[11px]">Stage 2 %</Label>
                <Input inputMode="decimal" value={form.s2Percent} onChange={(e) => setForm((f) => ({ ...f, s2Percent: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">up to RM</Label>
                <Input inputMode="decimal" value={form.s2Upto} onChange={(e) => setForm((f) => ({ ...f, s2Upto: e.target.value }))} />
              </div>
              <div />
              <div className="space-y-1">
                <Label className="text-[11px]">Stage 3 % (above)</Label>
                <Input inputMode="decimal" value={form.s3Percent} onChange={(e) => setForm((f) => ({ ...f, s3Percent: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Minimum fee RM</Label>
                <Input inputMode="decimal" value={form.minFee} onChange={(e) => setForm((f) => ({ ...f, minFee: e.target.value }))} />
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Stages are cumulative upper bounds: stage 1 covers RM0 → its bound, stage 2 up to the next, the final stage is open-ended. Rates accept up to 2 decimals (e.g. 2 or 0.75) and are stored as integer basis points.
            </p>
            <div className="space-y-1">
              <Label>Note (optional)</Label>
              <Input value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} placeholder="e.g. launch pricing" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={create} disabled={busy}>{busy ? "Creating…" : "Create version"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/* ---------------------------------------------------------- campaigns tab */

function CampaignsTab() {
  const list = useApi<CampaignsData>("/api/admin/fee-campaigns");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: "RM1 Days — Black Friday",
    description: "",
    startsAt: "", endsAt: "",
    feeCap: "1.00",
  });

  const create = async () => {
    setBusy(true);
    try {
      await apiSend("/api/admin/fee-campaigns", "POST", {
        name: form.name.trim(),
        description: form.description.trim() || null,
        startsAt: new Date(form.startsAt).toISOString(),
        endsAt: new Date(form.endsAt).toISOString(),
        feeCapMinor: toMinor(form.feeCap),
      });
      toast.success("Campaign created");
      setOpen(false);
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to create campaign");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (c: CampaignRow) => {
    try {
      await apiSend(`/api/admin/fee-campaigns/${c.id}`, "PATCH", { isActive: !c.isActive });
      toast.success(c.isActive ? "Campaign disabled" : "Campaign enabled");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    }
  };

  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="h-4 w-4" /> RM1 Days — promotional fee-cap campaigns
        </CardTitle>
        <CardDescription>
          During an active campaign the platform fee per qualifying seller order is capped (e.g. RM1). Standard progressive pricing is untouched; PSP processing charges are never discounted. Reusable for Black Friday, 11.11, 12.12, Ramadan…
        </CardDescription>
        <div className="flex justify-end">
          <Button size="sm" className="gap-1.5" onClick={() => setOpen(true)}>
            <Plus className="h-3.5 w-3.5" /> New campaign
          </Button>
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
        {list.error ? (
          <ErrorState message={list.error} onRetry={list.refetch} />
        ) : !list.data || list.data.campaigns.length === 0 ? (
          <EmptyState title="No campaigns yet" hint="Create the Black Friday RM1 campaign: cap the platform fee at RM1 per seller order for the campaign window." />
        ) : (
          <div className="overflow-hidden rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Campaign</TableHead>
                  <TableHead>Window (Asia/Kuala_Lumpur)</TableHead>
                  <TableHead>Fee cap</TableHead>
                  <TableHead>Report</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.data.campaigns.map((c) => {
                  const statusBadge =
                    !c.isActive ? <Badge variant="outline">disabled</Badge>
                    : c.status === "active" ? <Badge className={TONE_CLASS.teal}>active now</Badge>
                    : c.status === "expired" ? <Badge variant="outline">expired</Badge>
                    : <Badge variant="outline" className={TONE_CLASS.amber}>scheduled</Badge>;
                  return (
                    <TableRow key={c.id}>
                      <TableCell>
                        <p className="font-medium">{c.name}</p>
                        {c.description ? <p className="text-xs text-muted-foreground">{c.description}</p> : null}
                        <p className="text-[11px] text-muted-foreground">by {c.createdByEmail ?? "—"} · {fmtDT(c.createdAt)}</p>
                      </TableCell>
                      <TableCell className="text-xs">
                        {fmtDT(c.startsAt)} → {fmtDT(c.endsAt)}
                      </TableCell>
                      <TableCell><Money minor={c.feeCapMinor} /></TableCell>
                      <TableCell className="text-xs">
                        {c.report ? (
                          <>
                            <p>{c.report.qualifyingOrders} orders</p>
                            <p className="text-muted-foreground">RM {(c.report.totalSavingsMinor / 100).toFixed(2)} seller savings</p>
                          </>
                        ) : (
                          <span className="text-muted-foreground">—</span>
                        )}
                      </TableCell>
                      <TableCell>{statusBadge}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => toggle(c)}>{c.isActive ? "Disable" : "Enable"}</Button>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>New fee-cap campaign</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Campaign name</Label>
              <Input value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
            </div>
            <div className="space-y-1">
              <Label>Description (optional)</Label>
              <Input value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <Label className="text-[11px]">Starts (local, Asia/Kuala_Lumpur)</Label>
                <Input type="datetime-local" value={form.startsAt} onChange={(e) => setForm((f) => ({ ...f, startsAt: e.target.value }))} />
              </div>
              <div className="space-y-1">
                <Label className="text-[11px]">Ends (local)</Label>
                <Input type="datetime-local" value={form.endsAt} onChange={(e) => setForm((f) => ({ ...f, endsAt: e.target.value }))} />
              </div>
            </div>
            <div className="space-y-1">
              <Label>Promotional platform-fee cap (RM)</Label>
              <Input inputMode="decimal" value={form.feeCap} onChange={(e) => setForm((f) => ({ ...f, feeCap: e.target.value }))} />
              <p className="text-[11px] text-muted-foreground">
                Qualifying seller orders pay at most this platform fee during the window. PSP processing charges remain separately chargeable to sellers.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={create} disabled={busy || !form.startsAt || !form.endsAt}>{busy ? "Creating…" : "Create campaign"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}

/* -------------------------------------------------------- PSP estimates tab */

function PspTab() {
  const api = useApi<PspScheduleData>("/api/admin/psp-fee-schedule");
  const [rows, setRows] = useState<Record<string, { percent: string; fixedMinor: string }>>({});
  const [defPercent, setDefPercent] = useState("");
  const [defFixed, setDefFixed] = useState("0.00");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api.data) return;
    const next: Record<string, { percent: string; fixedMinor: string }> = {};
    for (const m of api.data.methodOptions) {
      const r = api.data.schedule.methods[m.key];
      // display the INTEGER bps rate as a percent string (75 → "0.75")
      next[m.key] = { percent: r ? formatBps(r.bps).replace("%", "") : "", fixedMinor: r ? (r.fixedMinor / 100).toFixed(2) : "0.00" };
    }
    setRows(next);
    setDefPercent(api.data.schedule.default ? formatBps(api.data.schedule.default.bps).replace("%", "") : "");
    setDefFixed(api.data.schedule.default ? (api.data.schedule.default.fixedMinor / 100).toFixed(2) : "0.00");
  }, [api.data]);

  const save = async () => {
    setBusy(true);
    try {
      // Percent inputs are parsed to INTEGER basis points — stored as bps only.
      const methods: Record<string, { bps: number; fixedMinor: number }> = {};
      for (const [key, r] of Object.entries(rows)) {
        if (r.percent === "") continue;
        methods[key] = { bps: requireBps(`${key} rate`, r.percent), fixedMinor: toMinor(r.fixedMinor) };
      }
      await apiSend("/api/admin/psp-fee-schedule", "PUT", {
        methods,
        default: defPercent !== "" ? { bps: requireBps("Default rate", defPercent), fixedMinor: toMinor(defFixed) } : null,
      });
      toast.success("PSP estimate schedule saved — seller previews now show estimated processing charges");
      void api.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <CardTitle className="flex items-center gap-2 text-base">
          <Banknote className="h-4 w-4" /> PSP processing estimates
        </CardTitle>
        <CardDescription>
          Estimated provider rates for seller-facing pricing previews ONLY — actual charges are booked from provider data (payment webhook / settlement reconciliation), never from this schedule. Enter rates ONLY from a real provider price sheet — NOMOFEE never invents provider pricing.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
        {api.error ? (
          <ErrorState message={api.error} onRetry={api.refetch} />
        ) : !api.data ? (
          <EmptyState title="Loading…" />
        ) : (
          <div className="space-y-4">
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Payment method</TableHead>
                    <TableHead>Estimated %</TableHead>
                    <TableHead>Estimated fixed fee RM</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {api.data.methodOptions.map((m) => (
                    <TableRow key={m.key}>
                      <TableCell className="text-sm">{m.label}</TableCell>
                      <TableCell>
                        <Input
                          inputMode="decimal"
                          placeholder="—"
                          className="h-8 w-24"
                          value={rows[m.key]?.percent ?? ""}
                          onChange={(e) => setRows((r) => ({ ...r, [m.key]: { percent: e.target.value, fixedMinor: r[m.key]?.fixedMinor ?? "0.00" } }))}
                        />
                      </TableCell>
                      <TableCell>
                        <Input
                          inputMode="decimal"
                          className="h-8 w-24"
                          value={rows[m.key]?.fixedMinor ?? "0.00"}
                          onChange={(e) => setRows((r) => ({ ...r, [m.key]: { percent: r[m.key]?.percent ?? "", fixedMinor: e.target.value } }))}
                        />
                      </TableCell>
                    </TableRow>
                  ))}
                  <TableRow>
                    <TableCell className="text-sm font-medium">Default (method not selected)</TableCell>
                    <TableCell>
                      <Input inputMode="decimal" placeholder="—" className="h-8 w-24" value={defPercent} onChange={(e) => setDefPercent(e.target.value)} />
                    </TableCell>
                    <TableCell>
                      <Input inputMode="decimal" className="h-8 w-24" value={defFixed} onChange={(e) => setDefFixed(e.target.value)} />
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] text-muted-foreground">
                Leave a method blank to exclude it from estimates. Sellers see “payment processing charged separately” until you configure reliable rates.
              </p>
              <Button size="sm" onClick={save} disabled={busy}>{busy ? "Saving…" : "Save schedule"}</Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------- revenue summary tab */

function SummaryTab() {
  const [days, setDays] = useState("90");
  const api = useApi<RevenueSummaryData>(`/api/admin/pricing/revenue-summary?days=${days}`);

  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarClock className="h-4 w-4" /> Pricing revenue summary
        </CardTitle>
        <CardDescription>
          Platform fee revenue (PLATFORM:REVENUE_COMMISSION) and PSP processing charges (PLATFORM:PSP_PASS_THROUGH) are reported SEPARATELY — PSP costs are seller-borne pass-through, never platform revenue or expense.
        </CardDescription>
        <div className="flex justify-end">
          <Select value={days} onValueChange={setDays}>
            <SelectTrigger className="h-8 w-32" aria-label="Period"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="7">7 days</SelectItem>
              <SelectItem value="30">30 days</SelectItem>
              <SelectItem value="90">90 days</SelectItem>
              <SelectItem value="365">1 year</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </CardHeader>
      <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
        {api.error ? (
          <ErrorState message={api.error} onRetry={api.refetch} />
        ) : !api.data ? (
          <EmptyState title="Loading…" />
        ) : (
          <div className="space-y-4">
            {api.data.activeConfig ? (
              <div className="rounded-lg border bg-muted/30 p-3">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Active pricing</p>
                <p className="mt-1 text-sm font-medium">v{api.data.activeConfig.version} — {api.data.activeConfig.name}</p>
                <p className="text-xs text-muted-foreground">{api.data.activeConfig.phrase}</p>
              </div>
            ) : (
              <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-400">
                No progressive pricing config is active — the platform is running on the legacy percent/fixed commission chain.
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="rounded-lg border p-3">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Platform fee revenue (net)</p>
                <p className="mt-1 text-lg font-bold text-teal-700 dark:text-teal-400">{formatMinor(api.data.summary.netPlatformFeeMinor)}</p>
                <p className="text-[11px] text-muted-foreground">gross {formatMinor(api.data.summary.platformFeeRevenueMinor)} − reversals {formatMinor(api.data.summary.feeReversalsMinor)}</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">PSP charges (seller-borne)</p>
                <p className="mt-1 text-lg font-bold">{formatMinor(api.data.summary.pspChargesBookedMinor)}</p>
                <p className="text-[11px] text-muted-foreground">pass-through — not platform revenue</p>
              </div>
              <div className="rounded-lg border p-3">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Campaign discounts granted</p>
                <p className="mt-1 text-lg font-bold text-amber-700 dark:text-amber-400">{formatMinor(api.data.summary.campaignDiscountsMinor)}</p>
                <p className="text-[11px] text-muted-foreground">promotional platform-fee waivers</p>
              </div>
            </div>
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Pricing version</TableHead>
                    <TableHead>Orders priced (period)</TableHead>
                    <TableHead>Subtotal volume</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {api.data.ordersByFeeVersion.length === 0 ? (
                    <TableRow><TableCell colSpan={3} className="text-center text-xs text-muted-foreground">No paid orders in the period</TableCell></TableRow>
                  ) : (
                    api.data.ordersByFeeVersion.map((v) => (
                      <TableRow key={String(v.version)}>
                        <TableCell className="font-medium">{v.version != null ? `v${v.version}` : "legacy"}</TableCell>
                        <TableCell>{v.orderCount}</TableCell>
                        <TableCell>{formatMinor(v.subtotalMinor)}</TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------------ shell */

export function PricingView() {
  return (
    <div className="space-y-4">
      <PageHeader
        title="Platform Pricing"
        description="Progressive per-seller-order pricing, RM1 Days campaigns, PSP cost separation and pricing revenue reporting."
      />
      <Tabs defaultValue="configs">
        <TabsList className="flex-wrap">
          <TabsTrigger value="configs">Progressive Pricing</TabsTrigger>
          <TabsTrigger value="campaigns">RM1 Days Campaigns</TabsTrigger>
          <TabsTrigger value="psp">PSP Estimates</TabsTrigger>
          <TabsTrigger value="summary">Revenue Summary</TabsTrigger>
        </TabsList>
        <TabsContent value="configs"><ConfigsTab /></TabsContent>
        <TabsContent value="campaigns"><CampaignsTab /></TabsContent>
        <TabsContent value="psp"><PspTab /></TabsContent>
        <TabsContent value="summary"><SummaryTab /></TabsContent>
      </Tabs>
    </div>
  );
}
