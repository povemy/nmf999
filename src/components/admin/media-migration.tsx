"use client";
// ============================================================================
// STORAGE MIGRATION TAB — Phase 2B (spec §7/§8/§9).
// ----------------------------------------------------------------------------
// The sixth internal pill-tab of the Media Infrastructure console:
//   • source/destination provider selection + READ-ONLY dry-run inventory
//     (eligible/skipped, counts, bytes, warnings — zero writes);
//   • job creation (the bounded IN-PROCESS worker does the file work — never
//     the request path);
//   • job list + live progress (poll while running);
//   • per-job detail: paged items with source/destination keys, both
//     checksums, attempts, failures, URL rewrite counts;
//   • control: pause / resume / cancel / retry-failed;
//   • PRIVILEGED rollback (typed ROLLBACK + reason + password + live TOTP).
// Honesty rules: source objects are NEVER deleted; unconfigured
// destinations block job creation; "unknown" is never dressed as zero.
// ============================================================================
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowRightLeft,
  Loader2,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Progress } from "@/components/ui/progress";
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
import { PrivilegedActionDialog } from "./media-privileged-dialog";
import type {
  MediaInfraMigrationPlanData,
  MediaInfraMigrationJobsData,
  MediaInfraMigrationJobDetailData,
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

const PROVIDERS = ["local", "r2", "bunny"] as const;
const PROVIDER_LABEL: Record<string, string> = { local: "Local Filesystem", r2: "Cloudflare R2", bunny: "Bunny.net Storage" };

const JOB_STATUS_TONE: Record<string, "gray" | "teal" | "emerald" | "amber" | "red"> = {
  queued: "gray",
  running: "teal",
  paused: "amber",
  completed: "emerald",
  failed: "red",
  cancelled: "gray",
  rolling_back: "amber",
  rolled_back: "gray",
};

export function MediaMigrationTab({ canOperate }: { canOperate: boolean }) {
  const caps = useAdminCaps();
  const can = canOperate ?? caps.can("media.infra");
  const jobs = useApi<MediaInfraMigrationJobsData>("/api/admin/media-infra/migration/jobs");

  const [source, setSource] = useState<"local" | "r2" | "bunny">("local");
  const [destination, setDestination] = useState<"local" | "r2" | "bunny">("bunny");
  const [rollbackWindowHours, setRollbackWindow] = useState(168);
  const [plan, setPlan] = useState<MediaInfraMigrationPlanData | null>(null);
  const [planning, setPlanning] = useState(false);
  const [creating, setCreating] = useState(false);

  const [detail, setDetail] = useState<MediaInfraMigrationJobDetailData | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailPage, setDetailPage] = useState(1);
  const [itemStatusFilter, setItemStatusFilter] = useState("all");

  const [rollbackOpen, setRollbackOpen] = useState(false);
  const [rollbackJob, setRollbackJob] = useState<string | null>(null);
  const [rolling, setRolling] = useState(false);

  /* Detail loader — declared before the polling effect so it can be used there. */
  const loadDetail = async (jobId: string, page = 1, select = false) => {
    setDetailLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), size: "15", itemStatus: itemStatusFilter });
      const { data } = await apiGet<MediaInfraMigrationJobDetailData>(`/api/admin/media-infra/migration/jobs/${jobId}?${params.toString()}`);
      setDetail(data);
      setDetailPage(page);
    } catch (e) {
      toast.error("Job detail failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setDetailLoading(false);
    }
  };

  /* Live progress polling while a job is running. */
  const running = useRef(false);
  useEffect(() => {
    const anyActive = jobs.data?.jobs.some((j) => ["queued", "running"].includes(j.status)) ?? false;
    running.current = anyActive;
    if (!anyActive) return;
    const t = setInterval(() => {
      void jobs.refetch();
      if (detail && ["queued", "running"].includes(detail.job.status)) void loadDetail(detail.job.id, detailPage, false);
    }, 4000);
    return () => clearInterval(t);
  }, [jobs.data, detail?.job.id, detail?.job.status, detailPage, detail, loadDetail]);

  const runDryRun = async () => {
    setPlanning(true);
    setPlan(null);
    try {
      const data = await apiSend<MediaInfraMigrationPlanData>("/api/admin/media-infra/migration/dry-run", "POST", { source, destination });
      setPlan(data);
      toast[data.sameProvider ? "warning" : "success"](`Dry run: ${data.totalObjects} eligible · ${data.skipped.length} skipped`, {
        description: data.warnings[0] ?? data.notes[0],
      });
    } catch (e) {
      toast.error("Dry run failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setPlanning(false);
    }
  };

  const createJob = async () => {
    setCreating(true);
    try {
      const data = await apiSend<{ jobId: string; totalObjects: number }>("/api/admin/media-infra/migration/jobs", "POST", {
        source,
        destination,
        rollbackWindowHours,
      });
      toast.success(`Migration job ${data.jobId.slice(0, 10)}… created`, { description: `${data.totalObjects} objects queued — the bounded worker is processing with 2-concurrent-item limits.` });
      setPlan(null);
      await jobs.refetch();
      await loadDetail(data.jobId, 1, true);
    } catch (e) {
      toast.error("Job creation refused", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setCreating(false);
    }
  };

  const control = async (jobId: string, action: string) => {
    try {
      const data = await apiSend<{ status: string; note: string }>(`/api/admin/media-infra/migration/jobs/${jobId}/control`, "POST", { action });
      toast.success(`${action}: ${data.status}`, { description: data.note });
      await jobs.refetch();
      if (detail?.job.id === jobId) await loadDetail(jobId, detailPage);
    } catch (e) {
      toast.error(`${action} refused`, { description: e instanceof Error ? e.message : "Unknown error" });
    }
  };

  const submitRollback = async (fields: { confirm: string; reason: string; password: string; code: string }) => {
    if (!rollbackJob) return;
    setRolling(true);
    try {
      const data = await apiSend<{ note: string; rollback?: { rolledBackItems: number; skippedItems: number; errors: string[] } }>(
        `/api/admin/media-infra/migration/jobs/${rollbackJob}/control`,
        "POST",
        { action: "rollback", ...fields }
      );
      toast.success("Rollback completed", { description: data.note });
      setRollbackOpen(false);
      setRollbackJob(null);
      await jobs.refetch();
      if (detail?.job.id) await loadDetail(detail.job.id, detailPage);
    } catch (e) {
      toast.error("Rollback failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setRolling(false);
    }
  };

  const j = jobs.data;

  if (jobs.error) return <ErrorState message={jobs.error} onRetry={() => void jobs.refetch()} />;
  if (jobs.loading || !j) return <TableSkeleton rows={5} cols={4} />;

  return (
    <div className="space-y-4">
      {/* Planner */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <ArrowRightLeft className="h-4 w-4 text-teal-600" /> Plan a migration
          </CardTitle>
          <CardDescription className="text-xs">
            Dry-run first (read-only inventory — zero writes). Job creation snapshots the eligible set; the bounded in-process worker (2 concurrent items, 3 attempts each) does the file work — never the request path. Source objects are NEVER deleted; rollback stays available inside the window.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          <div className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-muted-foreground">Source</span>
                <div className="flex flex-wrap gap-1.5">
                  {PROVIDERS.map((p) => (
                    <Button key={p} size="sm" variant={source === p ? "default" : "outline"} onClick={() => setSource(p)} disabled={planning || creating} className="min-h-[32px] text-xs">
                      {PROVIDER_LABEL[p]}
                    </Button>
                  ))}
                </div>
              </div>
              <ArrowRightLeft className="hidden h-4 w-4 text-muted-foreground sm:block" />
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-muted-foreground">Destination</span>
                <div className="flex flex-wrap gap-1.5">
                  {PROVIDERS.map((p) => (
                    <Button key={p} size="sm" variant={destination === p ? "default" : "outline"} onClick={() => setDestination(p)} disabled={planning || creating || p === source} className="min-h-[32px] text-xs">
                      {PROVIDER_LABEL[p]}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                Rollback window (hours, 1–720)
                <input
                  type="number"
                  min={1}
                  max={720}
                  value={rollbackWindowHours}
                  onChange={(e) => setRollbackWindow(Math.max(1, Math.min(720, Number(e.target.value) || 168)))}
                  className="h-8 w-20 rounded-md border border-input bg-background px-2 text-xs"
                  aria-label="Rollback window hours"
                />
              </label>
              <Button size="sm" variant="outline" onClick={() => void runDryRun()} disabled={planning || creating || !can} className="min-h-[36px]">
                {planning ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="mr-1.5 h-3.5 w-3.5" />} Dry-run inventory
              </Button>
            </div>

            {plan ? (
              <div className="space-y-2.5 border-t border-slate-200 pt-3 dark:border-slate-800">
                <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                  <KpiCard label="Eligible objects" value={plan.totalObjects.toLocaleString("en-MY")} />
                  <KpiCard label="Total bytes" value={fmtBytes(plan.totalBytes)} />
                  <KpiCard label="Skipped (ineligible)" value={plan.skipped.length.toLocaleString("en-MY")} tone="amber" />
                  <KpiCard label="Unknown-size objects" value={plan.unknownSizeObjects.toLocaleString("en-MY")} tone="amber" />
                </div>
                <div className="flex flex-wrap gap-3 text-xs">
                  <CheckRow ok={plan.sourceConfigured}>source configured</CheckRow>
                  <CheckRow ok={plan.destinationConfigured}>destination configured</CheckRow>
                </div>
                {plan.warnings.length > 0 ? (
                  <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
                    {plan.warnings.map((w) => (
                      <p key={w}>• {w}</p>
                    ))}
                  </div>
                ) : null}
                {plan.eligible.length > 0 ? (
                  <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
                    <Table>
                      <TableHeader>
                        <TableRow className="sticky top-0 bg-background">
                          <TableHead className="text-[11px]">Source key</TableHead>
                          <TableHead className="text-[11px]">Destination key</TableHead>
                          <TableHead className="text-[11px]">Bytes</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {plan.eligible.slice(0, 50).map((e) => (
                          <TableRow key={e.assetId}>
                            <TableCell className="max-w-[200px] truncate py-1.5 text-xs font-medium">{e.storageKey}</TableCell>
                            <TableCell className="max-w-[200px] truncate py-1.5 text-xs text-muted-foreground">{e.destinationKey}</TableCell>
                            <TableCell className="py-1.5 text-xs tabular-nums">{fmtBytes(e.byteSize)}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                    {plan.eligible.length > 50 ? <p className="px-3 py-2 text-[11px] text-muted-foreground">Showing 50 of {plan.eligible.length} — the full list is snapshotted into the job.</p> : null}
                  </div>
                ) : null}
                <div className="flex justify-end">
                  <Button
                    size="sm"
                    disabled={!can || plan.sameProvider || !plan.sourceConfigured || !plan.destinationConfigured || plan.eligible.length === 0 || creating}
                    onClick={() => void createJob()}
                    className="min-h-[36px]"
                  >
                    {creating ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <PlayCircle className="mr-1.5 h-3.5 w-3.5" />}
                    Create migration job ({plan.eligible.length} objects)
                  </Button>
                </div>
                {plan.notes.map((n) => (
                  <p key={n} className="text-[11px] leading-snug text-muted-foreground">
                    • {n}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        </CardContent>
      </Card>

      {/* Jobs list */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <CardTitle className="text-sm font-bold">Migration jobs</CardTitle>
              <CardDescription className="text-xs">
                Progress updates live while jobs run. The worker is in-process (single-instance posture — honestly reported: a multi-instance deployment would need queue leasing).
              </CardDescription>
            </div>
            <Badge variant="outline" className="whitespace-nowrap text-[10px]">
              worker: {j.workerRunning ? "running" : "idle"}
            </Badge>
          </div>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          {j.jobs.length === 0 ? (
            <EmptyState title="No migration jobs yet" hint="Run a dry-run inventory and create a job — progress, failures and rollback appear here." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[11px]">Job</TableHead>
                    <TableHead className="text-[11px]">Route</TableHead>
                    <TableHead className="text-[11px]">Status</TableHead>
                    <TableHead className="text-[11px]">Progress</TableHead>
                    <TableHead className="text-[11px]">Success / Fail / Skip</TableHead>
                    <TableHead className="text-[11px]">Bytes</TableHead>
                    <TableHead className="text-[11px]">Rollback</TableHead>
                    <TableHead className="text-[11px]">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {j.jobs.map((job) => (
                    <TableRow key={job.id}>
                      <TableCell className="py-1.5 text-xs">
                        <button className="font-medium underline-offset-2 hover:underline" onClick={() => void loadDetail(job.id, 1, true)}>
                          {job.id.slice(0, 12)}…
                        </button>
                        <p className="text-[10px] text-muted-foreground">{timeAgo(job.startedAt)}</p>
                      </TableCell>
                      <TableCell className="py-1.5 text-xs">
                        {job.sourceProvider} → {job.destinationProvider}
                      </TableCell>
                      <TableCell className="py-1.5">
                        <StatusChip status={job.status} />
                      </TableCell>
                      <TableCell className="w-[120px] py-1.5">
                        <div className="flex items-center gap-2">
                          <Progress value={job.progressPercent} className="h-1.5 w-16" />
                          <span className="text-[10px] tabular-nums text-muted-foreground">{job.progressPercent}%</span>
                        </div>
                      </TableCell>
                      <TableCell className="py-1.5 text-xs tabular-nums">
                        {job.successfulObjects} / <span className={job.failedObjects > 0 ? "text-rose-600 dark:text-rose-400" : ""}>{job.failedObjects}</span> / {job.skippedObjects}
                      </TableCell>
                      <TableCell className="py-1.5 text-xs tabular-nums" title={`${fmtBytes(job.verifiedBytes)} verified`}>
                        {fmtBytes(job.totalBytes)}
                      </TableCell>
                      <TableCell className="py-1.5 text-xs">
                        <Badge variant="outline" className={`text-[10px] ${job.rollbackStatus === "completed" ? "border-slate-300 text-slate-500" : ""}`}>
                          {job.rollbackStatus}
                        </Badge>
                        {job.rollbackDeadline && job.rollbackStatus === "none" ? <p className="text-[10px] text-muted-foreground">until {fmtDT(job.rollbackDeadline)}</p> : null}
                      </TableCell>
                      <TableCell className="py-1.5">
                        <div className="flex flex-wrap gap-1.5">
                          {["queued", "running"].includes(job.status) ? (
                            <>
                              <Button size="sm" variant="outline" disabled={!can} onClick={() => void control(job.id, "pause")} className="min-h-[28px] text-[11px]">
                                <PauseCircle className="mr-1 h-3 w-3" /> Pause
                              </Button>
                              <Button size="sm" variant="outline" disabled={!can} onClick={() => void control(job.id, "cancel")} className="min-h-[28px] text-[11px]">
                                <XCircle className="mr-1 h-3 w-3" /> Cancel
                              </Button>
                            </>
                          ) : null}
                          {job.status === "paused" ? (
                            <Button size="sm" variant="outline" disabled={!can} onClick={() => void control(job.id, "resume")} className="min-h-[28px] text-[11px]">
                              <PlayCircle className="mr-1 h-3 w-3" /> Resume
                            </Button>
                          ) : null}
                          {["failed", "completed"].includes(job.status) && job.failedObjects > 0 ? (
                            <Button size="sm" variant="outline" disabled={!can} onClick={() => void control(job.id, "retry-failed")} className="min-h-[28px] text-[11px]">
                              <RefreshCw className="mr-1 h-3 w-3" /> Retry failed
                            </Button>
                          ) : null}
                          {["completed", "failed"].includes(job.status) && job.rollbackStatus === "none" ? (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={!can || (job.rollbackDeadline ? Date.now() > new Date(job.rollbackDeadline).getTime() : false)}
                              onClick={() => {
                                setRollbackJob(job.id);
                                setRollbackOpen(true);
                              }}
                              className="min-h-[28px] border-amber-300 text-[11px] text-amber-700 hover:bg-amber-50 dark:border-amber-900 dark:text-amber-400"
                            >
                              <RotateCcw className="mr-1 h-3 w-3" /> Rollback
                            </Button>
                          ) : null}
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

      {/* Job detail */}
      {detail ? (
        <Card className="py-0">
          <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <CardTitle className="text-sm font-bold">
                  Job {detail.job.id.slice(0, 14)}… · {detail.job.sourceProvider} → {detail.job.destinationProvider}
                </CardTitle>
                <CardDescription className="text-xs">
                  Per-object audit: source → destination keys, both SHA-256 checksums, attempts, URL rewrites. {detailLoading ? "refreshing…" : ""}
                </CardDescription>
              </div>
              <div className="flex items-center gap-2">
                <StatusChip status={detail.job.status} />
                <Button size="sm" variant="ghost" onClick={() => setDetail(null)} className="min-h-[28px] text-xs">
                  Close
                </Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
            <div className="mb-3 grid grid-cols-2 gap-3 md:grid-cols-4">
              <KpiCard label="Objects" value={`${detail.job.successfulObjects + detail.job.failedObjects + detail.job.skippedObjects} / ${detail.job.totalObjects}`} />
              <KpiCard label="Verified bytes" value={fmtBytes(detail.job.verifiedBytes)} />
              <KpiCard label="Failed" value={detail.job.failedObjects.toLocaleString("en-MY")} tone={detail.job.failedObjects > 0 ? "red" : "plain"} />
              <KpiCard label="Last activity" value={timeAgo(detail.job.lastActivityAt)} />
            </div>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <select
                value={itemStatusFilter}
                onChange={(e) => {
                  setItemStatusFilter(e.target.value);
                  void loadDetail(detail.job.id, 1);
                }}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                aria-label="Filter items by status"
              >
                {["all", "pending", "in_progress", "verified", "completed", "failed", "skipped", "rolled_back"].map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
              <span className="text-xs text-muted-foreground">{detail.meta.total} items · page {detail.meta.page}</span>
            </div>
            <div className="overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[11px]">Source key</TableHead>
                    <TableHead className="text-[11px]">Destination key</TableHead>
                    <TableHead className="text-[11px]">Status</TableHead>
                    <TableHead className="text-[11px]">Checksums</TableHead>
                    <TableHead className="text-[11px]">Attempts</TableHead>
                    <TableHead className="text-[11px]">Rewrites</TableHead>
                    <TableHead className="text-[11px]">Error</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {detail.items.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="py-3 text-xs text-muted-foreground">
                        No items match the filter.
                      </TableCell>
                    </TableRow>
                  ) : (
                    detail.items.map((item) => (
                      <TableRow key={item.id}>
                        <TableCell className="max-w-[180px] truncate py-1.5 text-xs font-medium" title={item.sourceKey}>
                          {item.sourceKey}
                        </TableCell>
                        <TableCell className="max-w-[180px] truncate py-1.5 text-xs text-muted-foreground" title={item.destinationKey}>
                          {item.destinationKey}
                        </TableCell>
                        <TableCell className="py-1.5">
                          <StatusChip status={item.status} />
                        </TableCell>
                        <TableCell className="py-1.5 text-xs">
                          {item.checksumMatch === null ? (
                            <span className="text-muted-foreground">—</span>
                          ) : item.checksumMatch ? (
                            <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400">match ✓</span>
                          ) : (
                            <span className="font-mono text-[10px] text-rose-600 dark:text-rose-400">MISMATCH</span>
                          )}
                          <p className="font-mono text-[9px] text-muted-foreground">{item.checksumSource?.slice(0, 12) ?? "—"}</p>
                        </TableCell>
                        <TableCell className="py-1.5 text-xs tabular-nums">{item.attempts}</TableCell>
                        <TableCell className="py-1.5 text-xs tabular-nums">{item.rewrittenUrls}</TableCell>
                        <TableCell className="max-w-[200px] truncate py-1.5 text-xs text-rose-600 dark:text-rose-400" title={item.error ?? ""}>
                          {item.error ?? "—"}
                        </TableCell>
                      </TableRow>
                    ))
                  )}
                </TableBody>
              </Table>
            </div>
            <div className="mt-2">
              <Pager
                page={detail.meta.page}
                size={detail.meta.size}
                total={detail.meta.total}
                onPrev={() => void loadDetail(detail.job.id, Math.max(1, detail.meta.page - 1))}
                onNext={() => void loadDetail(detail.job.id, detail.meta.page + 1)}
              />
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* Migration safety notes */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <ShieldAlert className="h-4 w-4 text-teal-600" /> Migration safety contract
          </CardTitle>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 text-xs text-muted-foreground sm:px-6 sm:pb-5">
          <p>• The source object is never deleted — before, during or after the copy; it stays intact through the migration and the rollback window.</p>
          <p>• Every copied object is read back and checksum-verified (SHA-256) before any business URL or registry row is touched.</p>
          <p>• Business URLs pointing at the source are rewritten to the destination-canonical URL (journaled old→new); site-relative /uploads URLs also keep working through the permanent 308 redirect layer.</p>
          <p>• Rollback (privileged) reverses rewrites + registry identities and removes the copies we created — inside the window only.</p>
        </CardContent>
      </Card>

      <PrivilegedActionDialog
        open={rollbackOpen}
        onOpenChange={(o) => {
          if (!o) setRollbackOpen(false);
        }}
        title="Rollback this migration (privileged)"
        description="Reverses the completed items: business URLs restored to their previous values (only rows still carrying the migrated URL), registry identities restored, and the destination copies we created are removed best-effort. The SOURCE objects were never touched."
        expectedToken="ROLLBACK"
        submitLabel="Rollback migration"
        loading={rolling}
        onSubmit={submitRollback}
      />
    </div>
  );
}

export const MigrationIcon: LucideIcon = ArrowRightLeft;
