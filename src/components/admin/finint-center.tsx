"use client";
// ============================================================================
// FINANCIAL INTEGRITY CENTER (finint spec §7) — the admin console for the
// financial-integrity watchdog.
// ----------------------------------------------------------------------------
// Surfaces, in order:
//   §7.1  the honest health board (overall + ledger + business +
//         reconciliation + watchdog) — an unverified component shows
//         UNKNOWN / NOT_CONFIGURED / SIMULATED, never a silent green;
//   §7.2  monitoring cards from ACTUAL watchdog results (no fabricated data);
//   §7.3  the searchable investigation queue (findings) with the complete
//         evidence + financial timeline (§7.4) behind every incident;
//   §4.2  the containment register with deliberate, audited release;
//   §6    the scan history (every run: id, start, completion, status, scope).
//
// Design language: the shared admin primitives (ui-bits) — compact,
// operational, no oversized cards or decorative gradients (§7).
// ============================================================================
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  Gauge,
  Hourglass,
  Inbox,
  Loader2,
  PauseOctagon,
  Radar,
  RefreshCw,
  ScanSearch,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  ErrorState,
  Money,
  PageHeader,
  Pager,
  ReasonDialog,
  ScrollY,
  StatusChip,
  TONE_CLASS,
  fmtDT,
  timeAgo,
} from "./ui-bits";
import { apiGet, apiSend, useApi, useDebounced } from "./use-api";
import type {
  FinintContainmentRow,
  FinintFindingDetailData,
  FinintFindingRow,
  FinintInvestigateBody,
  FinintReleaseBody,
  FinintScanData,
  FinintScanRow,
  FinintStatusData,
} from "@/lib/types/api-contract";

/* --------------------------------------------------- health status mapping */

const PILL: Record<string, { label: string; cls: string }> = {
  HEALTHY: { label: "HEALTHY", cls: TONE_CLASS.teal },
  WARNING: { label: "WARNING", cls: TONE_CLASS.amber },
  CRITICAL: { label: "CRITICAL", cls: TONE_CLASS.red },
  DEGRADED: { label: "DEGRADED", cls: TONE_CLASS.amber },
  UNKNOWN: { label: "UNKNOWN", cls: "border-slate-300 bg-slate-100 text-slate-600" },
  SCAN_OVERDUE: { label: "SCAN OVERDUE", cls: TONE_CLASS.amber },
  NOT_CONFIGURED: { label: "NOT CONFIGURED", cls: "border-slate-300 bg-slate-100 text-slate-600" },
  SIMULATED: { label: "SIMULATED", cls: TONE_CLASS.amber },
};

function StatusPill({ status }: { status: string }) {
  const p = PILL[status] ?? { label: status, cls: "border-slate-300 bg-slate-100 text-slate-600" };
  return (
    <Badge variant="outline" className={cn("text-[10px] font-bold tracking-wider", p.cls)}>
      {p.label}
    </Badge>
  );
}

const SEVERITY_TONE: Record<string, string> = {
  critical: TONE_CLASS.red,
  high: TONE_CLASS.amber,
  medium: "border-slate-300 bg-slate-100 text-slate-600",
  low: "border-slate-300 bg-slate-100 text-slate-500",
};

/* ------------------------------------------------------------- main view */

export function FinintCenterView() {
  const status = useApi<FinintStatusData>("/api/admin/finint/status");
  const [tab, setTab] = useState<"incidents" | "containments" | "scans">("incidents");

  // Live health board — refetch on a 30 s cadence so the board never goes
  // silently stale (the watchdog interval is 5 min; this only re-reads the
  // recorded state, it never triggers scans).
  useEffect(() => {
    const t = setInterval(() => void status.refetch(), 30_000);
    return () => clearInterval(t);
  }, [status.refetch]);

  const [scanning, setScanning] = useState(false);
  const runScan = async () => {
    setScanning(true);
    try {
      const res = await apiSend<FinintScanData>("/api/admin/finint/scan", "POST");
      if (res.skipped) {
        toast.info(`Scan skipped — ${res.skipped}`);
      } else {
        toast.success(
          `Scan complete in ${(res.durationMs / 1000).toFixed(1)}s — ${res.findingsNew} new, ${res.findingsOpen} open${
            res.containmentsCreated > 0 ? `, ${res.containmentsCreated} containment(s) applied` : ""
          }${res.degraded ? " (some checks errored — NOT passes)" : ""}`
        );
      }
      void status.refetch();
      setTab("incidents");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Scan failed");
    } finally {
      setScanning(false);
    }
  };

  if (status.error) {
    return (
      <div className="space-y-4">
        <PageHeader title="Financial Integrity" description="Independent financial-integrity watchdog — three-pillar verification, incidents, containments." />
        <ErrorState
          message={status.error}
          onRetry={() => void status.refetch()}
          mfaLocked={status.errorCode === "MFA_ENROLLMENT_REQUIRED"}
        />
      </div>
    );
  }

  const h = status.data?.health;
  const m = status.data?.metrics;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Financial Integrity"
        description="Independent watchdog: double-entry ledger verification, business-logic financial verification and PSP reconciliation — a balanced ledger alone is never enough."
        actions={
          <>
            <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => void status.refetch()} disabled={status.loading}>
              <RefreshCw className={cn("h-4 w-4", status.loading && "animate-spin")} /> Refresh
            </Button>
            <Button size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => void runScan()} disabled={scanning}>
              {scanning ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanSearch className="h-4 w-4" />} Run scan
            </Button>
          </>
        }
      />

      {/* -------------------------------------------------- §7.1 health board */}
      {status.loading && !h ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {Array.from({ length: 5 }).map((_, i) => (
            <Card key={i} className="p-4">
              <div className="h-4 w-24 animate-pulse rounded bg-slate-200" />
              <div className="mt-3 h-6 w-28 animate-pulse rounded bg-slate-200" />
            </Card>
          ))}
        </div>
      ) : h ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
            {(
              [
                { key: "overall", label: "Overall", sub: `${h.openFindings} open finding(s) · ${h.openCritical} critical` },
                { key: "ledger", label: "Double-entry ledger", sub: `${m?.ledgerTxnCount ?? 0} journal(s) monitored` },
                { key: "business", label: "Business logic", sub: "entitlement · reserves · holds · duplicates" },
                { key: "reconciliation", label: "Reconciliation", sub: h.reconciliationDetail.realPspActive ? "real PSP adapter" : "sandbox mock PSP (simulated)" },
                { key: "watchdog", label: "Watchdog", sub: h.lastScanAt ? `last scan ${timeAgo(h.lastScanAt)} (${h.lastScanStatus ?? "?"})` : "no completed scan yet" },
              ] as const
            ).map((p) => (
              <Card key={p.key} className="p-4">
                <p className="text-[11px] font-bold uppercase tracking-wider text-slate-400">{p.label}</p>
                <div className="mt-2">
                  <StatusPill status={h[p.key as keyof typeof h] as string} />
                </div>
                <p className="mt-2 text-xs text-muted-foreground">{p.sub}</p>
              </Card>
            ))}
          </div>

          {/* Honest "why not healthy" reasons — the anti-green-washing block. */}
          {h.reasons.length > 0 ? (
            <Card className="border-amber-200 bg-amber-50/60 p-4">
              <p className="flex items-center gap-2 text-sm font-semibold text-amber-800">
                <AlertTriangle className="h-4 w-4" /> Why this is not a full pass
              </p>
              <ul className="mt-2 space-y-1">
                {h.reasons.map((r, i) => (
                  <li key={i} className="text-xs text-amber-800">
                    — {r}
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}

          {/* Reconciliation posture detail (§7.1 honesty: per-surface states). */}
          <Card className="p-4">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
              <p className="flex items-center gap-2 text-sm font-semibold">
                <ShieldCheck className="h-4 w-4 text-teal-600" /> Reconciliation surfaces
              </p>
              {(
                [
                  ["Payments", h.reconciliationDetail.payments],
                  ["PSP fees", h.reconciliationDetail.fees],
                  ["Refunds", h.reconciliationDetail.refunds],
                  ["Payouts", h.reconciliationDetail.payouts],
                  ["Settlement", h.reconciliationDetail.settlement],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">{label}</span>
                  <StatusPill status={value} />
                </div>
              ))}
              <span className="ml-auto text-xs text-muted-foreground">
                payout execution: <span className="font-medium text-slate-700">{h.reconciliationDetail.payoutMode}</span> · external PSP:{" "}
                <span className={cn("font-medium", h.reconciliationDetail.realPspActive ? "text-emerald-600" : "text-amber-600")}>
                  {h.reconciliationDetail.realPspActive ? "real adapter" : "mock (simulated)"}
                </span>
              </span>
            </div>
          </Card>

          {/* Containment posture line. */}
          <Card className={cn("p-4", h.containment.globalPause && "border-red-200 bg-red-50/60")}>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
              <p className="flex items-center gap-2 font-semibold">
                <PauseOctagon className={cn("h-4 w-4", h.containment.globalPause ? "text-red-600" : "text-slate-400")} /> Containments
              </p>
              <span className="text-xs text-muted-foreground">
                <strong className="tabular-nums text-slate-800">{h.containment.activeCount}</strong> active ·{" "}
                <strong className={cn("tabular-nums", h.containment.overdueCount > 0 ? "text-red-600" : "text-slate-800")}>{h.containment.overdueCount}</strong> overdue
                {h.containment.globalPause ? <span className="ml-2 font-semibold text-red-600">GLOBAL PAYOUT PAUSE ACTIVE</span> : null}
              </span>
              <span className="ml-auto text-xs text-muted-foreground">
                Release is a deliberate, audited admin action — overdue containments escalate, never auto-release.
              </span>
            </div>
          </Card>
        </div>
      ) : null}

      {/* -------------------------------------------------- §7.2 metric cards */}
      {m ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <MetricCard icon={Banknote} label="Journals monitored" value={m.ledgerTxnCount.toLocaleString()} sub={`${m.lastScanChecks} checks last scan${m.lastScanErrored > 0 ? ` · ${m.lastScanErrored} ERRORED` : ""}`} errored={m.lastScanErrored > 0} />
          <MetricCard icon={Gauge} label="Wallets monitored" value={m.walletsMonitored.toLocaleString()} sub="wallet ↔ ledger agreement" />
          <MetricCard
            icon={AlertTriangle}
            label="Open critical"
            value={(m.openBySeverity["critical"] ?? 0).toLocaleString()}
            sub={`${m.openBySeverity["high"] ?? 0} high · ${m.openBySeverity["medium"] ?? 0} medium · ${m.openBySeverity["low"] ?? 0} low`}
            errored={(m.openBySeverity["critical"] ?? 0) > 0}
          />
          <MetricCard icon={Radar} label="Scans (7 d)" value={m.scansLast7d.toLocaleString()} sub={m.lastScanAt ? `last ${timeAgo(m.lastScanAt)}` : "never"} />
          <MetricCard icon={Inbox} label="Findings (30 d)" value={m.findingsLast30d.toLocaleString()} sub="new incidents recorded" />
          <MetricCard icon={PauseOctagon} label="Containments (30 d)" value={m.containmentsLast30d.toLocaleString()} sub="money-flow holds applied" />
        </div>
      ) : null}

      {/* ------------------------------------------------------ tab switcher */}
      <div className="flex flex-wrap items-center gap-2">
        {(
          [
            ["incidents", "Investigation queue"],
            ["containments", "Containments"],
            ["scans", "Scan history"],
          ] as const
        ).map(([key, label]) => (
          <Button key={key} size="sm" variant={tab === key ? "default" : "outline"} className="min-h-[44px] sm:min-h-0" onClick={() => setTab(key)}>
            {label}
          </Button>
        ))}
      </div>

      {tab === "incidents" ? <IncidentsPanel /> : null}
      {tab === "containments" ? <ContainmentsPanel /> : null}
      {tab === "scans" ? <ScansPanel /> : null}
    </div>
  );
}

function MetricCard({
  icon: Icon,
  label,
  value,
  sub,
  errored,
}: {
  icon: LucideIcon;
  label: string;
  value: string;
  sub?: string;
  errored?: boolean;
}) {
  return (
    <Card className={cn("p-4", errored && "border-red-200 bg-red-50/50")}>
      <div className="flex items-center justify-between gap-2">
        <p className="truncate text-[11px] font-bold uppercase tracking-wider text-slate-400">{label}</p>
        <span className={cn("flex h-7 w-7 shrink-0 items-center justify-center rounded-lg", errored ? "bg-red-50 text-red-500" : "bg-slate-100 text-slate-500")}>
          <Icon className="h-3.5 w-3.5" />
        </span>
      </div>
      <div className="mt-2 text-2xl font-extrabold tabular-nums tracking-tight text-slate-900">{value}</div>
      {sub ? <div className={cn("mt-1 text-xs", errored ? "font-medium text-red-600" : "text-slate-400")}>{sub}</div> : null}
    </Card>
  );
}

/* ------------------------------------------------- §7.3 investigation queue */

const PAGE_SIZE = 20;

function IncidentsPanel() {
  const [page, setPage] = useState(1);
  const [fStatus, setFStatus] = useState("open");
  const [fSeverity, setFSeverity] = useState("all");
  const [fPillar, setFPillar] = useState("all");
  const [search, setSearch] = useState("");
  const q = useDebounced(search, 400);

  const url = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), size: String(PAGE_SIZE), status: fStatus, severity: fSeverity, pillar: fPillar });
    if (q) p.set("q", q);
    return `/api/admin/finint/findings?${p.toString()}`;
  }, [page, fStatus, fSeverity, fPillar, q]);

  const list = useApi<FinintFindingRow[]>(url);
  const [active, setActive] = useState<FinintFindingRow | null>(null);
  const [detail, setDetail] = useState<FinintFindingDetailData | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [dialog, setDialog] = useState<null | { kind: "assign" } | { kind: "resolve" } | { kind: "false_positive" }>(null);
  const [acting, setActing] = useState(false);

  const openDetail = async (row: FinintFindingRow) => {
    setActive(row);
    setDetail(null);
    setDetailOpen(true);
    try {
      const res = await apiGet<FinintFindingDetailData>(`/api/admin/finint/findings/${row.id}`);
      setDetail(res.data);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load evidence");
      setDetailOpen(false);
    }
  };

  const investigate = async (body: FinintInvestigateBody) => {
    if (!active) return;
    setActing(true);
    try {
      await apiSend(`/api/admin/finint/findings/${active.id}`, "POST", body);
      toast.success(
        body.action === "assign" ? "Investigation assigned" : body.action === "resolve" ? "Finding resolved (audited)" : "Marked false positive (audited)"
      );
      setDialog(null);
      void list.refetch();
      if (detailOpen) void openDetail(active);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    } finally {
      setActing(false);
    }
  };

  return (
    <div className="space-y-3">
      {/* filters */}
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
          placeholder="Search code / title / subject…"
          className="h-11 w-full sm:w-64"
        />
        <Select value={fStatus} onValueChange={(v) => { setFStatus(v); setPage(1); }}>
          <SelectTrigger className="h-11 w-full sm:w-44"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="open">Open + escalated</SelectItem>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="resolved">Resolved</SelectItem>
            <SelectItem value="false_positive">False positives</SelectItem>
          </SelectContent>
        </Select>
        <Select value={fSeverity} onValueChange={(v) => { setFSeverity(v); setPage(1); }}>
          <SelectTrigger className="h-11 w-full sm:w-36"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All severities</SelectItem>
            <SelectItem value="critical">Critical</SelectItem>
            <SelectItem value="high">High</SelectItem>
            <SelectItem value="medium">Medium</SelectItem>
            <SelectItem value="low">Low</SelectItem>
          </SelectContent>
        </Select>
        <Select value={fPillar} onValueChange={(v) => { setFPillar(v); setPage(1); }}>
          <SelectTrigger className="h-11 w-full sm:w-40"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All pillars</SelectItem>
            <SelectItem value="ledger">Ledger</SelectItem>
            <SelectItem value="business">Business logic</SelectItem>
            <SelectItem value="reconciliation">Reconciliation</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {list.error ? (
        <ErrorState message={list.error} onRetry={() => void list.refetch()} mfaLocked={list.errorCode === "MFA_ENROLLMENT_REQUIRED"} />
      ) : list.loading && !list.data ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }).map((_, i) => (
            <div key={i} className="h-12 animate-pulse rounded-lg bg-slate-100" />
          ))}
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-xl border border-slate-200/80">
            <ScrollY className="max-h-[520px]">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Severity</TableHead>
                    <TableHead>Incident</TableHead>
                    <TableHead>Subject</TableHead>
                    <TableHead>Expected / actual</TableHead>
                    <TableHead className="text-right">At risk</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Assigned</TableHead>
                    <TableHead>Last seen</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.data && list.data.length > 0 ? (
                    list.data.map((f) => (
                      <TableRow key={f.id} className="cursor-pointer" onClick={() => void openDetail(f)}>
                        <TableCell>
                          <Badge variant="outline" className={cn("text-[10px] font-bold uppercase", SEVERITY_TONE[f.severity] ?? "")}>
                            {f.severity}
                          </Badge>
                        </TableCell>
                        <TableCell className="max-w-[280px]">
                          <p className="truncate text-sm font-medium">{f.code}</p>
                          <p className="truncate text-xs text-muted-foreground">
                            {f.title} {f.occurrenceCount > 1 ? `· seen ${f.occurrenceCount}×` : ""}
                          </p>
                        </TableCell>
                        <TableCell className="max-w-[200px]">
                          <p className="truncate text-xs font-medium">{f.subjectLabel ?? f.subjectId}</p>
                          <p className="text-[11px] text-muted-foreground">{f.subjectType}</p>
                        </TableCell>
                        <TableCell className="text-xs tabular-nums">
                          {f.expectedMinor != null || f.actualMinor != null ? (
                            <span>
                              <Money minor={f.expectedMinor} muted /> / <Money minor={f.actualMinor} bold />
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right text-xs">
                          <Money minor={f.amountAtRiskMinor} bold className={(f.amountAtRiskMinor ?? 0) > 0 ? "text-red-600" : undefined} />
                        </TableCell>
                        <TableCell>
                          <StatusChip status={f.status} />
                        </TableCell>
                        <TableCell className="max-w-[160px] truncate text-xs">{f.assignedTo ?? <span className="text-muted-foreground">—</span>}</TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground" title={fmtDT(f.lastSeenAt)}>
                          {timeAgo(f.lastSeenAt)}
                        </TableCell>
                      </TableRow>
                    ))
                  ) : (
                    <TableRow>
                      <TableCell colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                        {list.loading ? "Loading…" : "No incidents match these filters — that is the honest state, not a placeholder."}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </ScrollY>
          </div>
          {list.meta ? (
            <Pager
              page={page}
              size={PAGE_SIZE}
              total={list.meta.total ?? 0}
              onPrev={() => setPage((p) => Math.max(1, p - 1))}
              onNext={() => setPage((p) => p + 1)}
            />
          ) : null}
        </>
      )}

      {/* ------------------------------------------- §7.3/§7.4 evidence dialog */}
      <DetailDialog
        open={detailOpen}
        onOpenChange={(o) => {
          setDetailOpen(o);
          if (!o) {
            setDetail(null);
            setActive(null);
          }
        }}
        row={active}
        detail={detail}
        onAssign={() => setDialog({ kind: "assign" })}
        onResolve={() => setDialog({ kind: "resolve" })}
        onFalsePositive={() => setDialog({ kind: "false_positive" })}
      />

      <ReasonDialog
        open={dialog?.kind === "assign"}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Assign investigation"
        description={active ? `${active.code} — record the admin email taking ownership of this incident.` : ""}
        placeholder="admin@nomofee.io"
        submitLabel="Assign"
        loading={acting}
        onSubmit={(note) => void investigate({ action: "assign", note })}
      />
      <ReasonDialog
        open={dialog?.kind === "resolve"}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Resolve incident"
        description={active ? `${active.code} — the justification is recorded on the finding and in the admin audit trail.` : ""}
        placeholder="Root cause + corrective action taken…"
        submitLabel="Resolve"
        loading={acting}
        onSubmit={(note) => void investigate({ action: "resolve", note })}
      />
      <ReasonDialog
        open={dialog?.kind === "false_positive"}
        onOpenChange={(o) => !o && setDialog(null)}
        title="Mark false positive"
        description={active ? `${active.code} — explains why the watchdog's finding does not represent a real discrepancy.` : ""}
        placeholder="Why this detection is a false positive…"
        submitLabel="Mark false positive"
        loading={acting}
        onSubmit={(note) => void investigate({ action: "false_positive", note })}
      />
    </div>
  );
}

/* --------------------------------------------------- §7.3/§7.4 detail sheet */

function DetailDialog({
  open,
  onOpenChange,
  row,
  detail,
  onAssign,
  onResolve,
  onFalsePositive,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  row: FinintFindingRow | null;
  detail: FinintFindingDetailData | null;
  onAssign: () => void;
  onResolve: () => void;
  onFalsePositive: () => void;
}) {
  const closed = row?.status === "resolved" || row?.status === "false_positive";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {row ? (
        <DialogContent className="max-h-[90vh] overflow-hidden sm:max-w-3xl">
          <DialogHeader>
            <div className="flex flex-wrap items-center gap-2 pr-8">
              <Badge variant="outline" className={cn("text-[10px] font-bold uppercase", SEVERITY_TONE[row.severity] ?? "")}>
                {row.severity}
              </Badge>
              <StatusChip status={row.status} />
              <span className="text-xs text-muted-foreground">{row.pillar} pillar</span>
            </div>
            <DialogTitle className="text-left">{row.code}</DialogTitle>
            <DialogDescription className="text-left">{row.title}</DialogDescription>
          </DialogHeader>

          <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
            <div>
              <p className="font-bold uppercase tracking-wider text-slate-400">Subject</p>
              <p className="mt-0.5 truncate">{row.subjectLabel ?? row.subjectId}</p>
              <p className="text-[11px] text-muted-foreground">{row.subjectType}</p>
            </div>
            <div>
              <p className="font-bold uppercase tracking-wider text-slate-400">Expected / actual</p>
              <p className="mt-0.5">
                <Money minor={row.expectedMinor} muted /> / <Money minor={row.actualMinor} bold />
              </p>
            </div>
            <div>
              <p className="font-bold uppercase tracking-wider text-slate-400">Amount at risk</p>
              <p className="mt-0.5">
                <Money minor={row.amountAtRiskMinor} bold className={(row.amountAtRiskMinor ?? 0) > 0 ? "text-red-600" : undefined} />
              </p>
            </div>
            <div>
              <p className="font-bold uppercase tracking-wider text-slate-400">Detected / last seen</p>
              <p className="mt-0.5">{fmtDT(row.firstSeenAt)}</p>
              <p className="text-[11px] text-muted-foreground">
                {fmtDT(row.lastSeenAt)} · {row.occurrenceCount}×
              </p>
            </div>
          </div>

          {!closed ? (
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="outline" className="h-10" onClick={onAssign}>
                Assign
              </Button>
              <Button size="sm" variant="outline" className="h-10" onClick={onResolve}>
                <CheckCircle2 className="h-4 w-4" /> Resolve
              </Button>
              <Button size="sm" variant="outline" className="h-10" onClick={onFalsePositive}>
                False positive
              </Button>
            </div>
          ) : (
            <p className="rounded-lg bg-slate-50 p-3 text-xs text-muted-foreground">
              Closed {row.status} by {row.resolvedBy ?? "?"} — {row.resolutionNote ?? ""}
            </p>
          )}

          <ScrollY className="max-h-[45vh] pr-1">
            <div className="space-y-5">
              {detail ? (
                <>
                  {/* timeline (§7.4 trace) */}
                  <section>
                    <h3 className="text-sm font-bold">Financial timeline</h3>
                    <ol className="mt-2 space-y-2">
                      {detail.timeline.map((t, i) => (
                        <li key={i} className="flex gap-3 text-xs">
                          <span className="w-36 shrink-0 whitespace-nowrap text-muted-foreground" title={fmtDT(t.at)}>
                            {fmtDT(t.at)}
                          </span>
                          <span>
                            <span className="font-medium">{t.actor}</span> — {t.action}
                            {t.detail != null ? (
                              <span className="block text-muted-foreground">{JSON.stringify(t.detail).slice(0, 220)}</span>
                            ) : null}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </section>

                  {/* containments (§4.2) */}
                  {detail.containments.length > 0 ? (
                    <section>
                      <h3 className="text-sm font-bold">Containments</h3>
                      <div className="mt-2 space-y-2">
                        {detail.containments.map((c) => (
                          <div key={c.id} className="rounded-lg border border-slate-200 p-3 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <StatusChip status={c.status} />
                              <span className="font-medium">{c.scopeType}</span>
                              <span className="text-muted-foreground">{c.scopeLabel ?? c.scopeId}</span>
                              <span className="ml-auto text-muted-foreground">review due {fmtDT(c.reviewDueAt)}</span>
                            </div>
                            <p className="mt-1 text-muted-foreground">
                              {c.ruleCode}: {c.reason}
                            </p>
                            {c.releasedAt ? (
                              <p className="mt-1 text-emerald-700">
                                Released {fmtDT(c.releasedAt)} by {c.releasedBy} — {c.releaseNote}
                              </p>
                            ) : null}
                          </div>
                        ))}
                      </div>
                      <p className="mt-2 text-[11px] text-muted-foreground">
                        Release lives in the Containments tab — a deliberate, audited action; overdue containments escalate, never auto-release.
                      </p>
                    </section>
                  ) : null}

                  {/* ledger slice (§7.4) */}
                  {detail.ledgerTxns.length > 0 ? (
                    <section>
                      <h3 className="text-sm font-bold">Ledger transactions touching this subject</h3>
                      <div className="mt-2 space-y-1">
                        {detail.ledgerTxns.map((t) => (
                          <p key={t.id} className="text-xs">
                            <span className="text-muted-foreground">{fmtDT(t.occurredAt)}</span> <span className="font-medium">{t.txnType}</span>
                            {t.refType ? (
                              <span className="text-muted-foreground">
                                {" "}· {t.refType}:{t.refId}
                              </span>
                            ) : null}
                            {t.description ? <span className="text-muted-foreground"> — {t.description}</span> : null}
                          </p>
                        ))}
                      </div>
                    </section>
                  ) : null}

                  {/* evidence */}
                  <section>
                    <h3 className="text-sm font-bold">Evidence (append-only)</h3>
                    <ScrollY className="mt-2 max-h-64 rounded-lg bg-slate-50 p-3">
                      <pre className="whitespace-pre-wrap break-all text-[11px] leading-relaxed text-slate-700">
                        {JSON.stringify(detail.evidence, null, 2)}
                      </pre>
                    </ScrollY>
                  </section>
                </>
              ) : (
                <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" /> Loading evidence + timeline…
                </div>
              )}
            </div>
          </ScrollY>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

/* ---------------------------------------------------- §4.2 containments */

function ContainmentsPanel() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("active");
  const url = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), size: String(PAGE_SIZE), status });
    return `/api/admin/finint/containments?${p.toString()}`;
  }, [page, status]);
  const list = useApi<FinintContainmentRow[]>(url);

  const [releaseTarget, setReleaseTarget] = useState<FinintContainmentRow | null>(null);
  const [releasing, setReleasing] = useState(false);

  const release = async (note: string) => {
    if (!releaseTarget) return;
    setReleasing(true);
    try {
      const body: FinintReleaseBody = { note };
      await apiSend(`/api/admin/finint/containments/${releaseTarget.id}/release`, "POST", body);
      toast.success("Containment released — money flow re-enabled (audited)");
      setReleaseTarget(null);
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Release failed");
    } finally {
      setReleasing(false);
    }
  };

  const now = Date.now();

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
          <SelectTrigger className="h-11 w-full sm:w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="active">Active (money held)</SelectItem>
            <SelectItem value="all">All (incl. released)</SelectItem>
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          A containment pauses a specific seller's payouts, one order's refunds, or (system-wide incidents) all payout authorizations. It never edits money.
        </p>
      </div>

      {list.error ? (
        <ErrorState message={list.error} onRetry={() => void list.refetch()} mfaLocked={list.errorCode === "MFA_ENROLLMENT_REQUIRED"} />
      ) : list.loading && !list.data ? (
        <div className="space-y-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <div key={i} className="h-12 animate-pulse rounded-lg bg-slate-100" />
          ))}
        </div>
      ) : (
        <>
          <div className="overflow-hidden rounded-xl border border-slate-200/80">
            <ScrollY className="max-h-[520px]">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Scope</TableHead>
                    <TableHead>Rule</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead className="text-right">At risk</TableHead>
                    <TableHead>Review due</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.data && list.data.length > 0 ? (
                    list.data.map((c) => {
                      const overdue = c.status === "active" && new Date(c.reviewDueAt).getTime() < now;
                      return (
                        <TableRow key={c.id}>
                          <TableCell className="max-w-[200px]">
                            <p className="truncate text-xs font-medium">{c.scopeLabel ?? c.scopeId}</p>
                            <p className="text-[11px] text-muted-foreground">{c.scopeType}</p>
                          </TableCell>
                          <TableCell className="max-w-[200px] truncate text-xs font-medium">{c.ruleCode}</TableCell>
                          <TableCell className="max-w-[280px] truncate text-xs text-muted-foreground">{c.reason}</TableCell>
                          <TableCell className="text-right text-xs">
                            <Money minor={c.amountAtRiskMinor} bold />
                          </TableCell>
                          <TableCell className="whitespace-nowrap text-xs">
                            {fmtDT(c.reviewDueAt)}
                            {overdue ? (
                              <Badge variant="outline" className={cn("ml-2 text-[10px] font-bold", TONE_CLASS.red)}>
                                OVERDUE
                              </Badge>
                            ) : null}
                          </TableCell>
                          <TableCell className="max-w-[140px] truncate text-xs text-muted-foreground">{c.createdBy}</TableCell>
                          <TableCell>
                            <StatusChip status={c.status} />
                            {c.releasedAt ? <p className="text-[11px] text-muted-foreground">by {c.releasedBy}</p> : null}
                          </TableCell>
                          <TableCell className="text-right">
                            {c.status === "active" ? (
                              <Button size="sm" variant="outline" className="h-9" onClick={() => setReleaseTarget(c)}>
                <Hourglass className="h-3.5 w-3.5" /> Release
                              </Button>
                            ) : (
                              <span className="text-xs text-muted-foreground">—</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  ) : (
                    <TableRow>
                      <TableCell colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                        {list.loading ? "Loading…" : "No active containments — no money flow is currently held by the watchdog."}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </ScrollY>
          </div>
          {list.meta ? (
            <Pager page={page} size={PAGE_SIZE} total={list.meta.total ?? 0} onPrev={() => setPage((p) => Math.max(1, p - 1))} onNext={() => setPage((p) => p + 1)} />
          ) : null}
        </>
      )}

      <ReasonDialog
        open={releaseTarget != null}
        onOpenChange={(o) => !o && setReleaseTarget(null)}
        title="Release containment"
        description={
          releaseTarget
            ? `${releaseTarget.scopeType} · ${releaseTarget.scopeLabel ?? releaseTarget.scopeId} — this RE-ENABLES the paused money flow. The justification is recorded on the row and in the admin audit trail.`
            : ""
        }
        placeholder="Investigation outcome + why it is safe to resume…"
        submitLabel="Release"
        destructive
        loading={releasing}
        onSubmit={(note) => void release(note)}
      />
    </div>
  );
}

/* -------------------------------------------------------- §6 scan history */

function ScansPanel() {
  const [page, setPage] = useState(1);
  const url = useMemo(() => `/api/admin/finint/scans?page=${page}&size=${PAGE_SIZE}`, [page]);
  const list = useApi<FinintScanRow[]>(url);

  if (list.error) {
    return <ErrorState message={list.error} onRetry={() => void list.refetch()} mfaLocked={list.errorCode === "MFA_ENROLLMENT_REQUIRED"} />;
  }

  return (
    <div className="space-y-3">
      <div className="overflow-hidden rounded-xl border border-slate-200/80">
        <ScrollY className="max-h-[520px]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Started</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Duration</TableHead>
                <TableHead className="text-right">New</TableHead>
                <TableHead className="text-right">Open</TableHead>
                <TableHead>Checks</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.loading && !list.data ? (
                <TableRow>
                  <TableCell colSpan={8} className="py-10 text-center text-sm text-muted-foreground">Loading…</TableCell>
                </TableRow>
              ) : list.data && list.data.length > 0 ? (
                list.data.map((s) => {
                  const errored = (s.checks ?? []).filter((c) => c.errored).length;
                  return (
                    <TableRow key={s.id}>
                      <TableCell className="whitespace-nowrap text-xs" title={fmtDT(s.startedAt)}>
                        {fmtDT(s.startedAt)}
                      </TableCell>
                      <TableCell className="text-xs">{s.trigger}</TableCell>
                      <TableCell className="text-xs">{s.scope}</TableCell>
                      <TableCell>
                        <StatusChip status={s.status} />
                      </TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{s.durationMs != null ? `${(s.durationMs / 1000).toFixed(1)}s` : "—"}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{s.findingsNew}</TableCell>
                      <TableCell className="text-right text-xs tabular-nums">{s.findingsOpen}</TableCell>
                      <TableCell className="text-xs">
                        {(s.checks ?? []).length} run
                        {errored > 0 ? (
                          <Badge variant="outline" className={cn("ml-2 text-[10px] font-bold", TONE_CLASS.red)}>
                            {errored} ERRORED
                          </Badge>
                        ) : null}
                        {s.errors && s.errors.length > 0 ? (
                          <p className="mt-1 max-w-[420px] truncate text-[11px] text-muted-foreground">
                            {s.errors.map((e) => `${e.check ?? "?"}: ${e.error ?? "?"}`).join(" | ")}
                          </p>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })
              ) : (
                <TableRow>
                  <TableCell colSpan={8} className="py-10 text-center text-sm text-muted-foreground">
                    No scans recorded yet — the watchdog has not run (it reports UNKNOWN, never green).
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </ScrollY>
      </div>
      {list.meta ? (
        <Pager page={page} size={PAGE_SIZE} total={list.meta.total ?? 0} onPrev={() => setPage((p) => Math.max(1, p - 1))} onNext={() => setPage((p) => p + 1)} />
      ) : null}
    </div>
  );
}
