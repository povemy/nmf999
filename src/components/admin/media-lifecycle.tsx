"use client";
// ============================================================================
// MEDIA LIFECYCLE TAB — Phase 2B (spec §5/§6/§9).
// ----------------------------------------------------------------------------
// The fifth internal pill-tab of the Media Infrastructure console:
//   • asset status board (active / pending_deletion / quarantined / deleted /
//     missing / orphaned / registration_pending);
//   • per-asset deletion eligibility preflight (server gate list rendered);
//   • deletion request (reason dialog) → pending queue with grace countdown
//     → PRIVILEGED confirmation (typed DELETE + reason + password + live
//     TOTP) → tombstone; cancel escapes the grace window;
//   • quarantine toggle per asset;
//   • orphan dry-run report (A–E classifications, unregistered objects,
//     affected bytes) — read-only;
//   • GC enqueue (privileged: typed GC) — puts VERIFIED orphans into the same
//     pending/grace/confirm pipeline; disabled until the operator enables it;
//   • deletion ledger history.
// The UI decides NOTHING — every gate is server-side; this view renders
// server verdicts and collects reasons/credentials for the privileged calls.
// ============================================================================
import { useState } from "react";
import { toast } from "sonner";
import {
  Ban,
  Clock,
  FileSearch,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  Trash2,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  CheckRow,
  EmptyState,
  ErrorState,
  KpiCard,
  Pager,
  StatusChip,
  TableSkeleton,
  fmtDT,
  timeAgo,
} from "./ui-bits";
import { apiGet, apiSend, useApi } from "./use-api";
import { useAdminCaps } from "./use-admin-caps";
import { ReasonDialog } from "./ui-bits";
import { PrivilegedActionDialog } from "./media-privileged-dialog";
import type {
  MediaInfraLifecycleData,
  MediaInfraEligibilityData,
  MediaInfraOrphanData,
  MediaInfraGcData,
  MediaLibraryRow,
} from "@/lib/types/api-contract";

/* ------------------------------------------------------------------ helpers */

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

const STATUS_LABELS: Record<string, string> = {
  active: "Active",
  registration_pending: "Registration pending",
  orphaned: "Orphaned",
  pending_deletion: "Pending deletion",
  quarantined: "Quarantined",
  deleted: "Deleted (tombstone)",
  missing: "Missing object",
  processing: "Processing (reserved)",
};

export function MediaLifecycleTab({ canOperate }: { canOperate: boolean }) {
  const caps = useAdminCaps();
  const can = canOperate ?? caps.can("media.infra");
  const board = useApi<MediaInfraLifecycleData>("/api/admin/media-infra/lifecycle");

  /* --- asset targeting (search + detail) --- */
  const [search, setSearch] = useState("");
  const [results, setResults] = useState<MediaLibraryRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [resultPage, setResultPage] = useState(1);
  const [target, setTarget] = useState<MediaLibraryRow | null>(null);
  const [eligibility, setEligibility] = useState<MediaInfraEligibilityData | null>(null);
  const [checkingEligibility, setCheckingEligibility] = useState(false);

  /* --- dialogs --- */
  const [requestOpen, setRequestOpen] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const [confirmAsset, setConfirmAsset] = useState<MediaInfraLifecycleData["pending"][number] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [gcOpen, setGcOpen] = useState(false);
  const [gcRunning, setGcRunning] = useState(false);
  const [gcResult, setGcResult] = useState<MediaInfraGcData | null>(null);

  /* --- orphan scan --- */
  const [orphan, setOrphan] = useState<MediaInfraOrphanData | null>(null);
  const [scanning, setScanning] = useState(false);

  const runSearch = async (page = 1) => {
    setSearching(true);
    try {
      const params = new URLSearchParams({ page: String(page), size: "8", sort: "createdAt", order: "desc" });
      if (search.trim()) params.set("search", search.trim());
      if (statusFilter) params.set("status", statusFilter);
      const { data } = await apiGet<MediaLibraryRow[]>(`/api/admin/media-infra/library?${params.toString()}`);
      setResults(data);
      setResultPage(page);
    } catch (e) {
      toast.error("Asset search failed", { description: e instanceof Error ? e.message : "Unknown error" });
      setResults([]);
    } finally {
      setSearching(false);
    }
  };

  const [statusFilter, setStatusFilter] = useState("");

  const checkEligibility = async (asset: MediaLibraryRow) => {
    setTarget(asset);
    setEligibility(null);
    setCheckingEligibility(true);
    try {
      const { data } = await apiGet<MediaInfraEligibilityData>(`/api/admin/media-infra/lifecycle/eligibility?assetId=${encodeURIComponent(asset.id)}`);
      setEligibility(data);
    } catch (e) {
      toast.error("Eligibility check failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setCheckingEligibility(false);
    }
  };

  const submitRequest = async (reason: string) => {
    if (!target) return;
    setRequesting(true);
    try {
      const data = await apiSend<{ assetId: string; graceUntil: string }>("/api/admin/media-infra/lifecycle/deletion/request", "POST", {
        assetId: target.id,
        reason,
      });
      toast.success("Deletion requested — grace window started", { description: `Confirmation becomes possible after ${new Date(data.graceUntil).toLocaleString()}` });
      setRequestOpen(false);
      void board.refetch();
      if (results) void runSearch(resultPage);
    } catch (e) {
      toast.error("Deletion request refused", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setRequesting(false);
    }
  };

  const submitConfirm = async (fields: { confirm: string; reason: string; password: string; code: string }) => {
    if (!confirmAsset) return;
    setConfirming(true);
    try {
      const data = await apiSend<{ outcome: string; detail: string }>("/api/admin/media-infra/lifecycle/deletion/confirm", "POST", {
        assetId: confirmAsset.assetId,
        ...fields,
      });
      toast[data.outcome === "completed" ? "success" : "warning"](`Deletion ${data.outcome}`, { description: data.detail });
      setConfirmAsset(null);
      void board.refetch();
    } catch (e) {
      toast.error("Deletion confirmation failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setConfirming(false);
    }
  };

  const cancelPending = async (assetId: string) => {
    try {
      await apiSend("/api/admin/media-infra/lifecycle/deletion/cancel", "POST", { assetId, reason: "Cancelled from the lifecycle board" });
      toast.success("Pending deletion cancelled — asset returned to active");
      void board.refetch();
    } catch (e) {
      toast.error("Cancel failed", { description: e instanceof Error ? e.message : "Unknown error" });
    }
  };

  const toggleQuarantine = async (asset: MediaLibraryRow, on: boolean) => {
    try {
      await apiSend("/api/admin/media-infra/lifecycle/quarantine", "POST", { assetId: asset.id, on });
      toast.success(on ? "Asset quarantined" : "Asset released from quarantine");
      void board.refetch();
      if (results) void runSearch(resultPage);
    } catch (e) {
      toast.error("Quarantine toggle failed", { description: e instanceof Error ? e.message : "Unknown error" });
    }
  };

  const runOrphanScan = async () => {
    setScanning(true);
    setOrphan(null);
    try {
      const data = await apiSend<MediaInfraOrphanData>("/api/admin/media-infra/lifecycle/orphan", "POST", {});
      setOrphan(data);
      toast.success("Orphan scan complete", { description: `${data.verifiedOrphans} verified · ${data.potentialOrphans} potential · ${data.missingObjects} missing` });
    } catch (e) {
      toast.error("Orphan scan failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setScanning(false);
    }
  };

  const submitGc = async (fields: { confirm: string; reason: string; password: string; code: string }) => {
    setGcRunning(true);
    try {
      const data = await apiSend<MediaInfraGcData>("/api/admin/media-infra/lifecycle/gc", "POST", { ...fields, cap: 25 });
      setGcResult(data);
      toast.success(`GC enqueued ${data.enqueued.length} asset(s)`, { description: `${data.skipped.length} skipped — see the report below.` });
      setGcOpen(false);
      void board.refetch();
    } catch (e) {
      toast.error("GC enqueue failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setGcRunning(false);
    }
  };

  const b = board.data;

  if (board.error) return <ErrorState message={board.error} onRetry={() => void board.refetch()} />;
  if (board.loading || !b) return <TableSkeleton rows={5} cols={4} />;

  return (
    <div className="space-y-4">
      {/* Status KPI row */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard label="Active" value={fmtCount(b.counts.active)} />
        <KpiCard label="Pending deletion" value={fmtCount(b.counts.pending_deletion)} tone="amber" />
        <KpiCard label="Quarantined" value={fmtCount(b.counts.quarantined)} tone="amber" />
        <KpiCard label="Deleted (tombstones)" value={fmtCount(b.counts.deleted)} tone="red" />
      </div>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard label="Missing objects" value={fmtCount(b.counts.missing)} tone="red" />
        <KpiCard label="Orphaned" value={fmtCount(b.counts.orphaned)} />
        <KpiCard label="Registration pending" value={fmtCount(b.counts.registration_pending)} />
        <KpiCard label="Grace window" value={`${b.settings.graceHours} h`} sub={`scan freshness ${b.settings.scanFreshHours} h`} />
      </div>

      {/* Pending deletion queue */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <Clock className="h-4 w-4 text-amber-600" /> Pending deletion queue
          </CardTitle>
          <CardDescription className="text-xs">
            Each entry passed the full eligibility gate at request time. Confirmation requires the grace window to elapse, a fresh zero-reference verification, and the privileged re-auth gate. The object stays intact until confirmed.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          {b.pending.length === 0 ? (
            <EmptyState title="No pending deletions" hint="Requests appear here after an admin submits one with a recorded reason." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[11px]">Asset</TableHead>
                    <TableHead className="text-[11px]">Provider</TableHead>
                    <TableHead className="text-[11px]">Bytes</TableHead>
                    <TableHead className="text-[11px]">Grace</TableHead>
                    <TableHead className="text-[11px]">Reason</TableHead>
                    <TableHead className="text-[11px]">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {b.pending.map((p) => (
                    <TableRow key={p.assetId}>
                      <TableCell className="max-w-[200px] py-1.5 text-xs font-medium">{p.storageKey}</TableCell>
                      <TableCell className="py-1.5 text-xs">{p.storageProvider}</TableCell>
                      <TableCell className="py-1.5 text-xs tabular-nums">{fmtBytes(p.byteSize)}</TableCell>
                      <TableCell className="py-1.5 text-xs">
                        {p.graceRemainingHours > 0 ? (
                          <Badge variant="outline" className="border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-400">
                            {p.graceRemainingHours}h left
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400">
                            elapsed
                          </Badge>
                        )}
                      </TableCell>
                      <TableCell className="max-w-[220px] truncate py-1.5 text-xs text-muted-foreground" title={p.reason ?? ""}>
                        {p.reason ?? "—"}
                      </TableCell>
                      <TableCell className="py-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!can || p.graceRemainingHours > 0}
                            onClick={() => setConfirmAsset(p)}
                            className="min-h-[30px] border-red-300 text-xs text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-400"
                          >
                            {p.graceRemainingHours > 0 ? "Locked (grace)" : <><Trash2 className="mr-1 h-3 w-3" /> Confirm delete</>}
                          </Button>
                          <Button size="sm" variant="outline" disabled={!can} onClick={() => void cancelPending(p.assetId)} className="min-h-[30px] text-xs">
                            <Undo2 className="mr-1 h-3 w-3" /> Cancel
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Asset targeting + eligibility */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <FileSearch className="h-4 w-4 text-teal-600" /> Asset lifecycle actions
          </CardTitle>
          <CardDescription className="text-xs">
            Search the registry, run the server-side eligibility preflight (fresh reference scan + object existence), then request deletion or quarantine. Zero references alone is NEVER treated as proof of deletability.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search registry (key, filename, URL)…"
              className="min-h-[40px]"
              onKeyDown={(e) => {
                if (e.key === "Enter") void runSearch(1);
              }}
            />
            <div className="flex gap-2">
              <Button variant="outline" size="sm" onClick={() => void runSearch(1)} disabled={searching} className="min-h-[36px]">
                {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Search
              </Button>
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="h-9 rounded-md border border-input bg-background px-3 text-xs"
                aria-label="Filter by status"
              >
                <option value="">Any status</option>
                {Object.entries(STATUS_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {results ? (
            <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[11px]">Asset</TableHead>
                    <TableHead className="text-[11px]">Status</TableHead>
                    <TableHead className="text-[11px]">Refs</TableHead>
                    <TableHead className="text-[11px]">Scan</TableHead>
                    <TableHead className="text-[11px]">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {results.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={5} className="py-3 text-xs text-muted-foreground">
                        No assets match.
                      </TableCell>
                    </TableRow>
                  ) : (
                    results.map((a) => (
                      <TableRow key={a.id}>
                        <TableCell className="max-w-[200px] py-1.5 text-xs font-medium">{a.storageKey}</TableCell>
                        <TableCell className="py-1.5">
                          <StatusChip status={STATUS_LABELS[a.status] ?? a.status} />
                        </TableCell>
                        <TableCell className="py-1.5 text-xs tabular-nums">{a.referenceCount}</TableCell>
                        <TableCell className="py-1.5 text-xs">{a.referenceScanStatus}</TableCell>
                        <TableCell className="py-1.5">
                          <div className="flex flex-wrap gap-1.5">
                            <Button size="sm" variant="outline" disabled={!can || a.status === "deleted"} onClick={() => void checkEligibility(a)} className="min-h-[30px] text-xs">
                              Check eligibility
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!can || !["active", "orphaned", "quarantined"].includes(a.status)}
                              onClick={() => void toggleQuarantine(a, a.status !== "quarantined")}
                              className="min-h-[30px] text-xs"
                            >
                              <Ban className="mr-1 h-3 w-3" /> {a.status === "quarantined" ? "Release" : "Quarantine"}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
              <div className="flex items-center justify-between border-t border-slate-200 px-3 py-2 dark:border-slate-800">
                <span className="text-xs text-muted-foreground">Registry search (server-side pagination)</span>
                <Pager page={resultPage} size={8} total={results.length} onPrev={() => void runSearch(resultPage - 1)} onNext={() => void runSearch(resultPage + 1)} />
              </div>
            </div>
          ) : null}

          {checkingEligibility ? (
            <p className="mt-3 text-xs text-muted-foreground">
              <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" /> Running the full server-side gate (fresh reference scan over every scanned field group + object existence probe)…
            </p>
          ) : null}

          {eligibility ? (
            <div className="mt-3 space-y-2 rounded-lg border border-slate-200/70 px-3 py-3 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <StatusChip status={eligibility.eligible ? "eligible" : "not_eligible"} />
                <span className="font-medium">{target?.storageKey}</span>
              </div>
              <div className="grid grid-cols-1 gap-1.5 text-xs sm:grid-cols-2">
                <CheckRow ok={eligibility.checks.assetFound}>asset found in registry</CheckRow>
                <CheckRow ok={eligibility.checks.providerManaged}>managed provider</CheckRow>
                <CheckRow ok={eligibility.checks.statusRequestable}>status active/orphaned</CheckRow>
                <CheckRow ok={eligibility.checks.referenceScanComplete}>completed reference scan</CheckRow>
                <CheckRow ok={eligibility.checks.scanFresh !== false}>scan fresh ({eligibility.checks.scanFresh === null ? "no timestamp" : eligibility.checks.scanFresh ? "yes" : "stale"})</CheckRow>
                <CheckRow ok={eligibility.checks.verifiedReferences === 0}>recorded verified refs: {eligibility.checks.verifiedReferences}</CheckRow>
                <CheckRow ok={eligibility.checks.freshVerifiedReferences === 0}>fresh scan refs: {eligibility.checks.freshVerifiedReferences ?? "—"}</CheckRow>
                <CheckRow ok={eligibility.checks.objectExists === true}>object exists {eligibility.checks.objectStatError ? `(error: ${eligibility.checks.objectStatError})` : ""}</CheckRow>
              </div>
              {eligibility.reasons.length > 0 ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
                  {eligibility.reasons.map((r) => (
                    <p key={r}>• {r}</p>
                  ))}
                </div>
              ) : null}
              <div className="flex justify-end">
                <Button size="sm" disabled={!can || !eligibility.eligible} onClick={() => setRequestOpen(true)} className="min-h-[36px] border-red-300 text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-400">
                  <Trash2 className="mr-1.5 h-3.5 w-3.5" /> Request deletion (grace-protected)
                </Button>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Orphan detection + GC */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <ScanSearch className="h-4 w-4 text-teal-600" /> Orphan detection &amp; garbage collection
          </CardTitle>
          <CardDescription className="text-xs">
            Read-only scan with strictly separate classifications (A verified / B potential / C missing / D unknown refs / E pending registration) plus unregistered physical objects. GC is OFF until the operator enables it (Setting media.gc.enabled) — it only enqueues verified orphans into the same grace + privileged-confirmation pipeline; nothing is ever deleted silently.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void runOrphanScan()} disabled={scanning || !can} className="min-h-[36px]">
              {scanning ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="mr-1.5 h-3.5 w-3.5" />} Run orphan scan (dry run)
            </Button>
            <Button size="sm" variant="outline" onClick={() => setGcOpen(true)} disabled={!can} className="min-h-[36px] border-amber-300 text-amber-700 hover:bg-amber-50 dark:border-amber-900 dark:text-amber-400">
              <ShieldAlert className="mr-1.5 h-3.5 w-3.5" /> Enqueue verified orphans (GC)
            </Button>
          </div>

          {orphan ? (
            <div className="mt-3 space-y-3">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <KpiCard label="Files inspected" value={fmtCount(orphan.filesInspected)} sub={orphan.inventoryTruncated ? "inventory truncated (lower bound)" : undefined} />
                <KpiCard label="Registered objects" value={fmtCount(orphan.registeredObjects)} />
                <KpiCard label="Unregistered objects" value={orphan.unregisteredObjects === null ? "unavailable" : fmtCount(orphan.unregisteredObjects)} />
                <KpiCard label="Referenced objects" value={fmtCount(orphan.referencedObjects)} />
              </div>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
                <KpiCard label="A · Verified orphans" value={fmtCount(orphan.verifiedOrphans)} tone="amber" />
                <KpiCard label="B · Potential orphans" value={fmtCount(orphan.potentialOrphans)} tone="amber" />
                <KpiCard label="C · Missing objects" value={fmtCount(orphan.missingObjects)} tone="red" />
                <KpiCard label="D · Unknown refs" value={fmtCount(orphan.unknownReferenceStatus)} />
                <KpiCard label="E · Pending registration" value={fmtCount(orphan.pendingRegistration)} />
              </div>
              <p className="text-xs text-muted-foreground">
                Affected bytes: <span className="font-semibold text-foreground">{fmtBytes(orphan.affectedBytes)}</span> · object checks: {orphan.objectChecks.performed} performed / {orphan.objectChecks.skipped} skipped / {orphan.objectChecks.errors} errors · scan age {orphan.scanAgeHours ?? "—"}h
              </p>
              {orphan.unregisteredSample.length > 0 ? (
                <div className="overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-[11px]">Unregistered physical object (sample)</TableHead>
                        <TableHead className="text-[11px]">Bytes</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {orphan.unregisteredSample.map((u) => (
                        <TableRow key={u.key}>
                          <TableCell className="max-w-[280px] truncate py-1.5 text-xs font-medium">{u.key}</TableCell>
                          <TableCell className="py-1.5 text-xs tabular-nums">{fmtBytes(u.bytes)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : null}
              {orphan.notes.map((n) => (
                <p key={n} className="text-[11px] leading-snug text-muted-foreground">
                  • {n}
                </p>
              ))}
            </div>
          ) : null}

          {gcResult ? (
            <div className="mt-3 rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
              <p className="font-semibold">Last GC enqueue ({fmtCount(gcResult.enqueued.length)} enqueued / {fmtCount(gcResult.skipped.length)} skipped)</p>
              {gcResult.enqueued.slice(0, 5).map((e) => (
                <p key={e.assetId} className="text-muted-foreground">
                  • enqueued: {e.storageKey}
                </p>
              ))}
              {gcResult.skipped.slice(0, 5).map((sk) => (
                <p key={sk.assetId} className="text-muted-foreground">
                  • skipped: {sk.storageKey} — {sk.reason}
                </p>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Deletion ledger */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="text-sm font-bold">Deletion ledger (permanent history)</CardTitle>
          <CardDescription className="text-xs">
            Every request, confirmation, block, failure and completion — tombstone evidence for every byte ever deleted.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          {b.recentLedger.length === 0 ? (
            <EmptyState title="No deletion history" hint="The ledger records every deletion attempt forever." />
          ) : (
            <div className="max-h-96 overflow-y-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
              <Table>
                <TableHeader>
                  <TableRow className="sticky top-0 bg-background">
                    <TableHead className="text-[11px]">When</TableHead>
                    <TableHead className="text-[11px]">Asset</TableHead>
                    <TableHead className="text-[11px]">Channel</TableHead>
                    <TableHead className="text-[11px]">Ledger status</TableHead>
                    <TableHead className="text-[11px]">Reason</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {b.recentLedger.map((l) => (
                    <TableRow key={l.id}>
                      <TableCell className="whitespace-nowrap py-1.5 text-xs">{timeAgo(l.requestedAt)}</TableCell>
                      <TableCell className="max-w-[180px] truncate py-1.5 text-xs font-medium" title={l.storageKey}>
                        {l.storageKey}
                      </TableCell>
                      <TableCell className="py-1.5 text-xs">{l.channel}</TableCell>
                      <TableCell className="py-1.5">
                        <StatusChip status={l.status} />
                      </TableCell>
                      <TableCell className="max-w-[200px] truncate py-1.5 text-xs text-muted-foreground" title={l.reason}>
                        {l.reason}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
          <div className="mt-3 flex justify-end">
            <Button variant="outline" size="sm" onClick={() => void board.refetch()} className="min-h-[36px]">
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> Refresh lifecycle board
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Dialogs */}
      <ReasonDialog
        open={requestOpen}
        onOpenChange={setRequestOpen}
        title="Request deletion (enters the grace window)"
        description={`Asset "${target?.storageKey ?? ""}". The server re-verification runs before the request is accepted. After the grace window elapses, a SECOND privileged confirmation (password + authenticator + typed DELETE) is required — the object is untouched until then.`}
        placeholder="Why should this asset be deleted? (10–500 characters, recorded permanently)"
        submitLabel="Request deletion"
        destructive
        loading={requesting}
        onSubmit={(reason) => void submitRequest(reason)}
      />

      <PrivilegedActionDialog
        open={confirmAsset !== null}
        onOpenChange={(o) => (o ? null : setConfirmAsset(null))}
        title="Confirm deletion (privileged)"
        description={`Deleting "${confirmAsset?.storageKey ?? ""}" PERMANENTLY removes the provider object. The server re-runs the full reference verification, deletes, and verifies the object is gone; the tombstone + ledger row are permanent.`}
        expectedToken="DELETE"
        submitLabel="Delete permanently"
        loading={confirming}
        onSubmit={submitConfirm}
      />

      <PrivilegedActionDialog
        open={gcOpen}
        onOpenChange={setGcOpen}
        title="Enqueue verified orphans for GC"
        description="Up to 25 verified orphans (past the unreferenced-age threshold, re-verified now) enter pending_deletion with the standard grace window. Nothing is deleted by this action — each still requires the privileged confirmation. Refused while GC is disabled in settings."
        expectedToken="GC"
        submitLabel="Enqueue orphans"
        loading={gcRunning}
        onSubmit={submitGc}
      />
    </div>
  );

  function fmtCount(n: number | null | undefined): string {
    return (n ?? 0).toLocaleString("en-MY");
  }
}

/** Icon export for shared use (tab registry). */
export const LifecycleIcon: LucideIcon = Clock;
