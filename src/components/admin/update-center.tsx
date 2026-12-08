"use client";
// ============================================================================
// UpdateCenterView — the Admin "System Update Center" (production update
// pipeline UI). Mounted in the admin shell's System group; visible to every
// admin role (moderator = read-only — the deploy action additionally
// requires the `system.update` capability, enforced SERVER-side; the nav
// gate here mirrors lib/admin-caps.ts so the UI never offers what the API
// would reject).
//
// Surface (task §2):
//   A Page header        — running version, branch, last check, deploy status
//   B Service monitor    — app :3000 / dev :3002 / chat :3003 / scheduler
//                          :3005, app-level probes + per-service pause/resume
//                          (deployment-headroom holds) + a headroom strip
//                          with live RSS and a master "pause all pausable"
//   C Update review      — version comparison + expandable changelog
//   D Deploy confirm     — exact reviewed SHA, services, rollback, downtime
//   E Live progress      — 9-stage stepper + terminal log panel + reconnect
//                          handling (502/503/network during restarts)
//   F Success screen     — installed/previous SHA, duration, changelog
//   G Failure screens    — failed_rolled_back vs rollback_failed (critical)
//   + Deployment history — bounded table from the persistent history file
//
// Reconnection contract (task §6): polls /api/admin/updates/status at 2 s
// while a job is active; on error doubles the interval (max 15 s) and shows
// "System restarting — waiting for services to reconnect…" WITHOUT treating
// the failure as an auth error. The active job id is persisted in
// localStorage; a page refresh resumes monitoring from server state.
// ============================================================================
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  Copy,
  ExternalLink,
  Gauge,
  History,
  Loader2,
  MinusCircle,
  Package,
  PauseCircle,
  Play,
  PowerOff,
  RefreshCw,
  Rocket,
  Server,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Undo2,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Textarea } from "@/components/ui/textarea";
import { apiGet, apiSend } from "./use-api";
import { useApp } from "@/lib/app-store";
import { roleHasCap } from "@/lib/admin-caps";
import { ConfirmDialog, ErrorState, PageHeader, StatusChip, fmtDT } from "./ui-bits";
import type {
  DevServerHoldStatus,
  PausableServiceSnapshot,
  ServiceHoldStatus,
  UpdateCheckData,
  UpdateCommitInfo,
  UpdateHistoryData,
  UpdateJobState,
  UpdateServiceStatus,
  UpdateServicesData,
  UpdateStageState,
} from "@/lib/types/api-contract";

const JOB_LS_KEY = "nmf-uc-active-job";

/* ------------------------------------------------------------ small bits */

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

function fmtDuration(ms: number | null): string {
  if (ms == null) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function relativeAge(iso: string | null, now: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

async function copyToClipboard(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  } catch {
    toast.error("Copy failed", { description: "Select the text and copy manually." });
  }
}

/* -------------------------------------------------------- service monitor */

const SERVICE_TONE: Record<UpdateServiceStatus["status"], string> = {
  online: "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300",
  held: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300",
  degraded: "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300",
  // Legacy value (no longer produced): a down dev server must read as DOWN.
  expected_offline: "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300",
  offline: "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300",
  unknown: "border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900/50 dark:text-slate-300",
};

const SERVICE_STATUS_LABEL: Record<UpdateServiceStatus["status"], string> = {
  online: "Online",
  held: "Paused (held)",
  degraded: "Degraded",
  offline: "Offline",
  expected_offline: "Offline",
  unknown: "Unknown",
};

function fmtGB(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** MB-aware formatter for the headroom strip (stays in MB below 1 GB). */
function fmtMB(mb: number): string {
  return mb >= 1024 ? fmtGB(mb) : `${Math.max(1, Math.round(mb))} MB`;
}

function ServiceTile({ svc, footer }: { svc: UpdateServiceStatus; footer?: ReactNode }) {
  const dot =
    svc.status === "online"
      ? "bg-emerald-500"
      : svc.status === "held" || svc.status === "degraded"
        ? "bg-amber-500"
        : svc.status === "offline" || svc.status === "expected_offline"
          ? "bg-red-500"
          : "bg-slate-400";
  return (
    <div className="rounded-xl border p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${dot}`} aria-hidden />
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold">{svc.name}</p>
            <p className="text-xs text-muted-foreground">Port {svc.port}</p>
          </div>
        </div>
        <Badge variant="outline" className={`shrink-0 text-[10px] ${SERVICE_TONE[svc.status]}`}>
          {SERVICE_STATUS_LABEL[svc.status]}
        </Badge>
      </div>
      <p className="mt-2 line-clamp-2 text-xs text-muted-foreground" title={svc.detail}>{svc.detail}</p>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        {svc.latencyMs != null ? <span>{svc.latencyMs} ms</span> : null}
        <span>{svc.checkedAt ? fmtDT(svc.checkedAt) : "—"}</span>
      </div>
      {svc.warning ? (
        <p className="mt-2 flex items-start gap-1.5 rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden /> {svc.warning}
        </p>
      ) : null}
      {footer ? <div className="mt-2 space-y-2 border-t pt-2">{footer}</div> : null}
    </div>
  );
}

/* -------------------------------------------------- dev-server hold footer */

/** The Development Server tile's action footer: the "Stop Dev Server"
 *  control (with the recorded REASON), the hold state while stopped, and the
 *  resume control. Exists because release builds need ~2.6 GB free and are
 *  OOM-killed (exit 137) without the ~1 GB this frees. */
function DevServerFooter({
  hold,
  devOnline,
  memory,
  canDeploy,
  now,
  stopping,
  resuming,
  onStopClick,
  onResumeClick,
}: {
  hold: DevServerHoldStatus | null;
  devOnline: boolean;
  memory: { availableMb: number; totalMb: number } | null;
  canDeploy: boolean;
  now: number;
  stopping: boolean;
  resuming: boolean;
  onStopClick: () => void;
  onResumeClick: () => void;
}) {
  // Offline with NO hold — unexpected (the supervisor should be reviving
  // it). The tile is red; give the operator the context inline.
  if (!hold && !devOnline) {
    return (
      <p className="text-[11px] leading-snug text-muted-foreground">
        Offline — no hold is active. The dev supervisor should bring it back within ~30 s; if it stays down, check supervisor.log.
      </p>
    );
  }

  if (hold?.active) {
    return (
      <>
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <p className="flex items-center gap-1.5 font-medium">
            <PauseCircle className="h-3 w-3 shrink-0" aria-hidden /> Held — the supervisor will not restart it
          </p>
          {hold.reason ? <p className="mt-1 leading-snug">“{hold.reason}”</p> : null}
          <p className="mt-1 text-amber-700/80 dark:text-amber-300/80">
            {hold.requestedBy ? `by ${hold.requestedBy} · ` : ""}
            {hold.requestedAt ? relativeAge(hold.requestedAt, now) : ""}
          </p>
          {hold.jobId ? (
            <p className="mt-1 leading-snug">
              Linked to deployment <span className="font-mono">{hold.jobId}</span> — it stays down until that
              deployment&apos;s outcome is noted.
            </p>
          ) : (
            <p className="mt-1 leading-snug">
              It stays down until a deployment outcome is noted (success or failure) — or until resumed manually.
            </p>
          )}
        </div>
        {canDeploy ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1.5 text-xs"
            onClick={onResumeClick}
            disabled={resuming}
          >
            {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
            {resuming ? "Releasing hold…" : "Resume Dev Server"}
          </Button>
        ) : null}
      </>
    );
  }

  if (hold?.releaseKind === "deployment-outcome" && hold.deploymentOutcome) {
    return (
      <>
        <p className="text-[11px] leading-snug text-muted-foreground">
          Deployment outcome noted — <span className="font-medium">{hold.deploymentOutcome.status}</span> (job{" "}
          <span className="font-mono">{hold.deploymentOutcome.jobId}</span>,{" "}
          <span className="font-mono">{hold.deploymentOutcome.targetShortSha}</span>) — hold released{" "}
          {hold.releasedAt ? relativeAge(hold.releasedAt, now) : ""}.{" "}
          {devOnline ? "The dev server is back online." : "The dev server is restarting automatically."}
        </p>
        {devOnline && canDeploy ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1.5 text-xs"
            onClick={onStopClick}
            disabled={stopping}
          >
            <PowerOff className="h-3 w-3" aria-hidden /> Stop Dev Server
          </Button>
        ) : null}
      </>
    );
  }

  if (devOnline) {
    return (
      <>
        {canDeploy ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1.5 text-xs"
            onClick={onStopClick}
            disabled={stopping}
          >
            <PowerOff className="h-3 w-3" aria-hidden /> Stop Dev Server
          </Button>
        ) : null}
        {memory && memory.availableMb < 2600 ? (
          <p className="flex items-start gap-1.5 text-[11px] leading-snug text-amber-800 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            Only {fmtGB(memory.availableMb)} free — the release build needs ~2.6 GB. Stopping the dev server frees ~1 GB.
          </p>
        ) : null}
      </>
    );
  }

  return null;
}

/* ------------------------------------------------- aux service hold footer */

/** Chat-hub / scheduler tile footer: the "Pause for deployment" control
 *  (headroom hold with a recorded reason — same contract as the dev-server
 *  stop), the held state while paused, and resume/start. These services are
 *  small (~30–40 MB each) but every megabyte counts near the release build's
 *  ~2.6 GB peak, and pausing the scheduler also quietens its 30 s cron/DB
 *  activity during the build window. */
function AuxServiceFooter({
  name,
  hold,
  running,
  canDeploy,
  now,
  resuming,
  onPauseClick,
  onResumeClick,
  impact,
}: {
  name: string;
  hold: ServiceHoldStatus | null;
  running: boolean;
  canDeploy: boolean;
  now: number;
  resuming: boolean;
  onPauseClick: () => void;
  onResumeClick: () => void;
  impact: string;
}) {
  if (hold?.active) {
    return (
      <>
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-2 py-1.5 text-[11px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <p className="flex items-center gap-1.5 font-medium">
            <PauseCircle className="h-3 w-3 shrink-0" aria-hidden /> Paused — held for deployment headroom
          </p>
          {hold.reason ? <p className="mt-1 leading-snug">“{hold.reason}”</p> : null}
          <p className="mt-1 text-amber-700/80 dark:text-amber-300/80">
            {hold.requestedBy ? `by ${hold.requestedBy} · ` : ""}
            {hold.requestedAt ? relativeAge(hold.requestedAt, now) : ""}
          </p>
          <p className="mt-1 leading-snug">
            {hold.jobId ? (
              <>
                Linked to deployment <span className="font-mono">{hold.jobId}</span> — it resumes when that deployment’s
                outcome is noted.
              </>
            ) : (
              "It resumes automatically when a deployment outcome is noted — or you can resume it manually below."
            )}
          </p>
        </div>
        {canDeploy ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1.5 text-xs"
            onClick={onResumeClick}
            disabled={resuming}
          >
            {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
            {resuming ? "Resuming…" : `Resume ${name}`}
          </Button>
        ) : null}
      </>
    );
  }

  if (running) {
    return (
      <>
        {canDeploy ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full gap-1.5 text-xs"
            onClick={onPauseClick}
          >
            <PauseCircle className="h-3 w-3" aria-hidden /> Pause for deployment
          </Button>
        ) : null}
        <p className="text-[11px] leading-snug text-muted-foreground">{impact}</p>
      </>
    );
  }

  // Down WITHOUT a hold (crashed / never started) — offer a start.
  return canDeploy ? (
    <Button
      size="sm"
      variant="outline"
      className="h-8 w-full gap-1.5 text-xs"
      onClick={onResumeClick}
      disabled={resuming}
    >
      {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
      {resuming ? "Starting…" : `Start ${name}`}
    </Button>
  ) : (
    <p className="text-[11px] leading-snug text-muted-foreground">
      Not running — an administrator can start it from here.
    </p>
  );
}

/* ------------------------------------------------------------ changelog */

function CommitRow({ commit }: { commit: UpdateCommitInfo }) {
  const firstLine = commit.message.split("\n")[0];
  const rest = commit.message.split("\n").slice(1).join("\n").trim();
  const files = commit.files;
  return (
    <Collapsible className="rounded-lg border">
      <CollapsibleTrigger className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left hover:bg-muted/40 disabled:opacity-60">
        <ChevronDown className="mt-1 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform data-[state=open]:rotate-180" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{firstLine}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-muted-foreground">
            <span className="font-mono">{commit.shortSha}</span>
            <span>{commit.author}</span>
            <span>{fmtDT(commit.committedAt)}</span>
            {files.added + files.modified + files.deleted > 0 ? (
              <span className="text-muted-foreground/80">
                +{files.added} ~{files.modified} −{files.deleted}
              </span>
            ) : null}
          </p>
        </div>
        <a
          href={commit.url}
          target="_blank"
          rel="noreferrer"
          className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground"
          aria-label={`View commit ${commit.shortSha} on GitHub`}
          onClick={(e) => e.stopPropagation()}
        >
          <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        </a>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t px-3 py-2.5">
        {rest ? <pre className="mb-2 max-h-32 overflow-y-auto whitespace-pre-wrap rounded bg-muted/50 p-2 font-mono text-[11px] leading-relaxed">{rest}</pre> : null}
        {commit.sampleFiles.length > 0 ? (
          <ul className="max-h-32 space-y-0.5 overflow-y-auto text-[11px] text-muted-foreground">
            {commit.sampleFiles.map((f, i) => (
              <li key={i} className="truncate font-mono">{f}</li>
            ))}
          </ul>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

/* ----------------------------------------------------------- stage stepper */

function StageIcon({ st }: { st: UpdateStageState }) {
  if (st.status === "in_progress") return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-teal-600 dark:text-teal-400" aria-hidden />;
  if (st.status === "completed") return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />;
  if (st.status === "failed") return <XCircle className="h-4 w-4 shrink-0 text-red-600 dark:text-red-400" aria-hidden />;
  if (st.status === "skipped") return <MinusCircle className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />;
  return <Clock className="h-4 w-4 shrink-0 text-muted-foreground/50" aria-hidden />;
}

function StageList({ stages }: { stages: UpdateStageState[] }) {
  return (
    <ol className="space-y-0">
      {stages.map((st, i) => (
        <li key={st.id} className="relative flex gap-3 pb-4 last:pb-0">
          {i < stages.length - 1 ? (
            <span
              aria-hidden
              className={`absolute left-2 top-5 h-[calc(100%-0.75rem)] w-px ${
                st.status === "completed" ? "bg-emerald-300 dark:bg-emerald-800" : "bg-border"
              }`}
            />
          ) : null}
          <StageIcon st={st} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <p className={`text-sm font-medium ${st.status === "pending" ? "text-muted-foreground/70" : ""}`}>{st.label}</p>
              {st.simulated ? (
                <Badge variant="outline" className="border-amber-200 bg-amber-50 text-[9px] text-amber-700 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300">
                  simulated
                </Badge>
              ) : null}
            </div>
            {st.message ? <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{st.message}</p> : null}
            {st.startedAt ? (
              <p className="mt-0.5 text-[11px] text-muted-foreground/70">
                {fmtDT(st.startedAt)}
                {st.completedAt ? ` → ${new Date(st.completedAt).toLocaleTimeString()}` : ""}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/* ------------------------------------------------------------- main view */

export function UpdateCenterView() {
  const me = useApp((s) => s.me);
  // MeState is a discriminated union — .admin only exists on loaded members.
  const role = me.loaded && me.admin ? me.admin.role : "";
  const canDeploy = roleHasCap(role, "system.update");

  const now = useNow();

  // Service board (light, polled).
  const [services, setServices] = useState<UpdateServicesData | null>(null);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [servicesError, setServicesError] = useState<string | null>(null);

  // Update check (on demand + after deployments).
  const [check, setCheck] = useState<UpdateCheckData | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  // Deployment job (polled with backoff).
  const [job, setJob] = useState<UpdateJobState | null>(null);
  const [reconnectErrCount, setReconnectErrCount] = useState(0);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);

  // Deploy dialog.
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deploying, setDeploying] = useState(false);

  // Dev-server hold: stop (with reason) + resume actions.
  const [stopOpen, setStopOpen] = useState(false);
  const [stopReason, setStopReason] = useState(
    "Free memory for the deployment build — release builds need ~2.6 GB free at peak."
  );
  const [stopping, setStopping] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resuming, setResuming] = useState(false);

  // Pausable-services headroom: pause (chat / scheduler / all incl. dev,
  // with a recorded reason) + resume actions — same hold contract as the
  // dev-server stop, extended to the auxiliary services.
  const [pauseTarget, setPauseTarget] = useState<"chat" | "scheduler" | "all" | null>(null);
  const [pauseReason, setPauseReason] = useState(
    "Free memory for the deployment build — pausable services resume automatically once the deployment outcome is noted."
  );
  const [pausing, setPausing] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<"chat" | "scheduler" | "all" | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);

  // History.
  const [history, setHistory] = useState<UpdateHistoryData | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const logRef = useRef<HTMLPreElement | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const jobActive = job != null && !["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"].includes(job.status);

  /* ----------------------------------------------------------- fetchers */

  const fetchServices = useCallback(async () => {
    setServicesLoading(true);
    try {
      const { data } = await apiGet<UpdateServicesData>("/api/admin/system/services");
      setServices(data);
      setServicesError(null);
    } catch (e) {
      setServicesError(e instanceof Error ? e.message : "Service probe failed");
    } finally {
      setServicesLoading(false);
    }
  }, []);

  const runCheck = useCallback(async () => {
    setChecking(true);
    try {
      const { data } = await apiGet<UpdateCheckData>("/api/admin/updates/check");
      setCheck(data);
      setCheckError(null);
    } catch (e) {
      setCheckError(e instanceof Error ? e.message : "Update check failed");
    } finally {
      setChecking(false);
    }
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      const { data } = await apiGet<UpdateHistoryData>("/api/admin/updates/history");
      setHistory(data);
    } catch {
      /* history is supplementary — silent */
    }
  }, []);

  /** Status poll with reconnect/backoff semantics (task §6): any failure
   *  while a job is ACTIVE = "restarting" banner + exponential backoff,
   *  never an auth verdict. Idle failures retry quietly at 10 s. */
  const pollStatus = useCallback(async () => {
    try {
      const { data } = await apiGet<UpdateJobState | null>("/api/admin/updates/status");
      setJob(data);
      setReconnectErrCount(0);
      setStatusLoadError(null);
      if (data?.jobId) {
        try {
          window.localStorage.setItem(JOB_LS_KEY, data.jobId);
        } catch { /* private mode */ }
      }
    } catch (e) {
      setReconnectErrCount((n) => n + 1);
      setStatusLoadError(e instanceof Error ? e.message : "status unavailable");
    }
  }, []);

  /* ------------------------------------------------------------- effects */

  // Mount: initial loads (check runs once automatically).
  useEffect(() => {
    void fetchServices();
    void runCheck();
    void fetchHistory();
    void pollStatus();
  }, [fetchServices, runCheck, fetchHistory, pollStatus]);

  // Service board refresh (15 s).
  useEffect(() => {
    const t = setInterval(() => void fetchServices(), 15_000);
    return () => clearInterval(t);
  }, [fetchServices]);

  // Status poll: 2 s active / 8 s idle, backoff ×2 (max 15 s) on errors.
  useEffect(() => {
    let cancelled = false;
    const tick = () => {
      if (cancelled) return;
      const delay = jobActive
        ? Math.min(2000 * 2 ** reconnectErrCount, 15_000)
        : reconnectErrCount > 0
          ? Math.min(8000 * 2 ** (reconnectErrCount - 1), 15_000)
          : 8000;
      pollRef.current = setTimeout(async () => {
        await pollStatus();
        if (!cancelled) tick();
      }, delay);
    };
    tick();
    return () => {
      cancelled = true;
      if (pollRef.current) clearTimeout(pollRef.current);
    };
  }, [pollStatus, jobActive, reconnectErrCount]);

  // When a job transitions to terminal → refresh check + history once.
  const prevActiveRef = useRef(false);
  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = jobActive;
    if (wasActive && !jobActive && job) {
      void runCheck();
      void fetchHistory();
      void fetchServices();
    }
  }, [jobActive, job, runCheck, fetchHistory, fetchServices]);

  // beforeunload guard ONLY while an update is running (task §6).
  useEffect(() => {
    if (!jobActive) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [jobActive]);

  // Terminal panel autoscroll.
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [job?.logTail?.length]);

  /* ------------------------------------------------------------- actions */

  const startDeploy = async () => {
    if (!check?.latestSha || deploying) return;
    setDeploying(true);
    try {
      await apiSend("/api/admin/updates/install", "POST", { targetSha: check.latestSha });
      setConfirmOpen(false);
      try {
        window.localStorage.setItem(JOB_LS_KEY, "pending");
      } catch { /* private mode */ }
      toast.success("Deployment started", { description: "The approved commit is being installed — progress updates live below." });
      await pollStatus();
    } catch (e) {
      toast.error("Could not start the deployment", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setDeploying(false);
    }
  };

  const acknowledge = async () => {
    if (!job?.jobId) return;
    try {
      await apiSend("/api/admin/updates/acknowledge", "POST", { jobId: job.jobId });
      toast.success("Acknowledged");
      await pollStatus();
      void fetchHistory();
    } catch (e) {
      toast.error("Could not acknowledge", { description: e instanceof Error ? e.message : String(e) });
    }
  };

  /** Stop the dev server FORCIBLY with a recorded reason. The supervisor
   *  honors the hold: :3002 stays down until a deployment outcome is noted
   *  (or a manual resume) — freeing ~1 GB for the release build. */
  const stopDevServer = async () => {
    if (stopping) return;
    if (stopReason.trim().length < 8) {
      toast.error("A reason is required", { description: "The system records why the dev server was stopped — at least 8 characters." });
      return;
    }
    setStopping(true);
    try {
      const res = await apiSend<{ wasRunning: boolean; killedProcessCount: number }>(
        "/api/admin/updates/dev-server/stop",
        "POST",
        { reason: stopReason.trim() }
      );
      toast.success("Dev server stopped", {
        description: res.wasRunning
          ? `Stopped ${res.killedProcessCount} process group${res.killedProcessCount === 1 ? "" : "s"}. It stays down until a deployment outcome is noted — or you resume it.`
          : "It was already down — the hold is recorded and the supervisor will not start it.",
      });
      setStopOpen(false);
      await fetchServices();
    } catch (e) {
      toast.error("Could not stop the dev server", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setStopping(false);
    }
  };

  /** Release an active hold — the supervisor restarts :3002 (~10–30 s). */
  const resumeDevServer = async () => {
    if (resuming) return;
    setResuming(true);
    try {
      await apiSend("/api/admin/updates/dev-server/resume", "POST", {});
      toast.success("Hold released", { description: "The supervisor is bringing the dev server back (≈10–30 s including warmup)." });
      setResumeOpen(false);
      await fetchServices();
    } catch (e) {
      toast.error("Could not resume", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setResuming(false);
    }
  };

  /** Pause pausable services (chat / scheduler / “all” incl. the dev server)
   *  with a recorded reason. Holds are honored by every heal path; the
   *  services resume automatically when a deployment outcome is noted. */
  const pauseServices = async () => {
    if (!pauseTarget || pausing) return;
    if (pauseReason.trim().length < 8) {
      toast.error("A reason is required", { description: "The system records why the services were paused — at least 8 characters." });
      return;
    }
    setPausing(true);
    try {
      const res = await apiSend<{ paused: string[]; wasRunning: string[]; freedEstimateMb: number }>(
        "/api/admin/updates/services/stop",
        "POST",
        { service: pauseTarget, reason: pauseReason.trim() }
      );
      toast.success(res.paused.length > 1 ? "Services paused" : "Service paused", {
        description: `${res.paused.join(", ")} now held${res.freedEstimateMb > 0 ? ` — ≈${fmtMB(res.freedEstimateMb)} freed` : ""}. They resume automatically when a deployment outcome is noted (or on manual resume).`,
      });
      setPauseTarget(null);
      await fetchServices();
    } catch (e) {
      toast.error("Could not pause the services", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setPausing(false);
    }
  };

  /** Resume paused services — releases the hold(s) and revives them
   *  immediately (chat/scheduler: seconds; dev server: ~10–30 s). */
  const resumeServices = async (target: "chat" | "scheduler" | "all") => {
    if (resumingId) return;
    setResumingId(target);
    try {
      const res = await apiSend<{ resumed: string[] }>("/api/admin/updates/services/resume", "POST", { service: target });
      toast.success("Resume triggered", {
        description: `${res.resumed.length > 0 ? res.resumed.join(", ") : target} — the chat hub and scheduler return within seconds; the dev server takes ~10–30 s (including warmup).`,
      });
      setResumeTarget(null);
      await fetchServices();
    } catch (e) {
      toast.error("Could not resume", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setResumingId(null);
    }
  };

  /* ------------------------------------------------------------ derived */

  const reviewedSha = check?.latestSha ?? null;
  const pendingCount = check?.commitsAhead ?? 0;

  // Dev-server tile context (hold + memory travel with the services poll).
  const devHold = services?.devServerHold ?? null;
  const memory = services?.memory ?? null;
  const devOnline = services?.services.find((s) => s.id === "dev")?.status === "online";

  // Pausable-services context: holds + live snapshot for the headroom strip.
  const auxHolds = services?.serviceHolds ?? null;
  const pausable = services?.pausable ?? [];
  const chatOnline = services?.services.find((s) => s.id === "chat")?.status === "online";
  const schedulerOnline = services?.services.find((s) => s.id === "scheduler")?.status === "online";
  const appHealthy = services?.services.find((s) => s.id === "app")?.healthy ?? false;
  const anyPausableRunning = pausable.some((p) => p.running);
  const anyHeld = pausable.some((p) => p.held);
  const totalPausableMb = pausable.filter((p) => p.running).reduce((a, p) => a + (p.rssMb ?? 0), 0);
  const pausableSummary = pausable
    .map((p) => `${p.name} ${p.held ? "(already paused)" : p.running && p.rssMb ? `~${fmtMB(p.rssMb)}` : p.running ? "(running)" : "(down)"}`)
    .join(" · ");

  /** Build-headroom advisory next to the Deploy action: the 2026-12-08
   *  deployment was OOM-killed (exit 137) with the whole stack resident. */
  const memoryHint = useMemo(() => {
    if (!check?.updateAvailable || !memory) return null;
    const low = memory.availableMb < 2600;
    if (!low) {
      return (
        <p className="text-xs text-muted-foreground">
          Build headroom: <span className="font-medium text-emerald-700 dark:text-emerald-300">{fmtGB(memory.availableMb)} free</span> — enough for the release build (~2.6 GB peak).
        </p>
      );
    }
    return (
      <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>
          Only <span className="font-semibold">{fmtGB(memory.availableMb)} free</span> — the release build needs ~2.6 GB and can be
          OOM-killed without headroom.{" "}
          {devOnline
            ? `Use “Pause all pausable” in the headroom strip below to free ≈${fmtMB(totalPausableMb > 0 ? totalPausableMb : 1100)} — services resume automatically once the deployment outcome is noted.`
            : devHold?.active
              ? "The dev server is already paused — pausing the chat hub and scheduler (headroom strip below) frees a little more and quietens cron activity during the build."
              : "Consider pausing non-essential services before deploying (headroom strip below)."}
        </span>
      </p>
    );
  }, [check?.updateAvailable, memory, devOnline, devHold, totalPausableMb]);

  const terminalBanner = useMemo(() => {
    if (!job || jobActive) return null;
    if (job.acknowledgedAt) return null;
    if (job.status === "succeeded") {
      return (
        <Card className="border-emerald-200 py-0 dark:border-emerald-900">
          <CardHeader className="px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="h-4 w-4" aria-hidden /> Update succeeded
              {job.safeMode ? (
                <Badge variant="outline" className="border-amber-200 bg-amber-50 text-[10px] text-amber-700 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300">
                  safe-mode drill
                </Badge>
              ) : null}
            </CardTitle>
            <CardDescription>
              Deployed {job.installedSha?.slice(0, 7) ?? job.targetShortSha} (was {job.previousSha?.slice(0, 7) ?? "—"}) in {fmtDuration(job.durationMs)} — completed {job.completedAt ? fmtDT(job.completedAt) : "—"}.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 p-4 sm:p-6 sm:pt-3">
            <div className="grid gap-2 text-xs sm:grid-cols-3">
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Installed commit</p>
                <p className="mt-0.5 font-mono">{job.installedSha?.slice(0, 7) ?? job.targetShortSha}</p>
              </div>
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Previous commit</p>
                <p className="mt-0.5 font-mono">{job.previousSha?.slice(0, 7) ?? "—"}</p>
              </div>
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Commits installed</p>
                <p className="mt-0.5">{job.commits.length}</p>
              </div>
            </div>
            {services ? (
              <p className="text-xs text-muted-foreground">
                Current services: app {services.services.find((s) => s.id === "app")?.healthy ? "healthy" : "unhealthy"} · chat{" "}
                {services.services.find((s) => s.id === "chat")?.healthy ? "healthy" : "unhealthy"} · scheduler{" "}
                {services.services.find((s) => s.id === "scheduler")?.healthy ? "healthy" : "unhealthy"}
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {canDeploy ? (
                <Button size="sm" className="min-h-[38px]" onClick={() => void acknowledge()}>Acknowledge</Button>
              ) : (
                <p className="text-xs text-muted-foreground">An administrator (superadmin/ops) can acknowledge this result.</p>
              )}
            </div>
          </CardContent>
        </Card>
      );
    }
    const rolledBack = job.status === "failed_rolled_back";
    const rollbackFailed = job.status === "rollback_failed";
    if (rolledBack || rollbackFailed || job.status === "failed") {
      return (
        <Card className={rollbackFailed ? "border-red-300 py-0 dark:border-red-900" : "border-amber-200 py-0 dark:border-amber-900"}>
          <CardHeader className="px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
            <CardTitle className={`flex flex-wrap items-center gap-2 text-base ${rollbackFailed ? "text-red-700 dark:text-red-300" : "text-amber-800 dark:text-amber-300"}`}>
              {rollbackFailed ? <ShieldAlert className="h-4 w-4" aria-hidden /> : <Undo2 className="h-4 w-4" aria-hidden />}
              {rollbackFailed ? "Update failed — rollback FAILED (manual intervention required)" : rolledBack ? "Update failed — previous version restored" : "Update failed — live application untouched"}
            </CardTitle>
            <CardDescription>{job.failureReason ?? "The deployment did not complete."}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 p-4 sm:p-6 sm:pt-3">
            <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Failed stage</p>
                <p className="mt-0.5 capitalize">{job.failureStage?.replace(/_/g, " ") ?? "—"}</p>
              </div>
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Target commit</p>
                <p className="mt-0.5 font-mono">{job.targetShortSha}</p>
              </div>
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Previous commit</p>
                <p className="mt-0.5 font-mono">{job.previousSha?.slice(0, 7) ?? "—"}</p>
              </div>
              <div className="rounded-lg border p-2.5">
                <p className="text-muted-foreground">Rollback</p>
                <p className="mt-0.5 capitalize">{job.rollback.status}{job.rollback.completedAt ? ` · ${fmtDT(job.rollback.completedAt)}` : ""}</p>
              </div>
            </div>
            {rollbackFailed ? (
              <p className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50/80 px-3 py-2.5 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                Automatic rollback did NOT verify healthy. Last recovery step: {job.rollback.lastStep ?? "—"}. Do not assume the previous
                version is serving — check the service board above and the deployment log, then follow the manual recovery procedure in the
                documentation.
              </p>
            ) : rolledBack ? (
              <p className="flex items-start gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2.5 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
                <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                Restored to {job.rollback.restoredSha?.slice(0, 7) ?? job.previousSha?.slice(0, 7) ?? "—"} and verified healthy at{" "}
                {job.rollback.completedAt ? fmtDT(job.rollback.completedAt) : "—"}.
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">
                The failure happened before activation — the live application was never switched and services were not restarted.
              </p>
            )}
            {canDeploy ? (
              <Button size="sm" variant="outline" className="min-h-[38px]" onClick={() => void acknowledge()}>
                Acknowledge
              </Button>
            ) : (
              <p className="text-xs text-muted-foreground">An administrator (superadmin/ops) can acknowledge this result.</p>
            )}
          </CardContent>
        </Card>
      );
    }
    return null;
  }, [job, jobActive, services, canDeploy, acknowledge]);

  /* -------------------------------------------------------------- render */

  return (
    <div className="space-y-4">
      <PageHeader
        title="System Update Center"
        description="Monitor system health, review application updates and manage deployments."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {check ? (
              <Badge variant="outline" className="gap-1.5 font-mono text-[11px]">
                <Server className="h-3 w-3" aria-hidden />
                {check.runningShortSha ?? "unknown"} @ {check.repo.branch}
              </Badge>
            ) : null}
            <Button variant="outline" size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => void runCheck()} disabled={checking}>
              <RefreshCw className={checking ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} aria-hidden />
              {checking ? "Checking…" : "Check for Updates"}
            </Button>
          </div>
        }
      />

      {/* Reconnect banner — active job + failing polls (restart window). */}
      {jobActive && reconnectErrCount > 0 ? (
        <div className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          System restarting — waiting for services to reconnect… (retrying every {Math.min(2 * 2 ** (reconnectErrCount - 1), 15)}s)
        </div>
      ) : null}

      {/* E. Live deployment progress (active job). */}
      {jobActive && job ? (
        <Card className="py-0">
          <CardHeader className="px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
            <CardTitle className="flex flex-wrap items-center gap-2 text-base">
              <Rocket className="h-4 w-4 text-teal-600 dark:text-teal-400" aria-hidden /> Deployment in progress
              <StatusChip status={job.status} />
              {job.safeMode ? (
                <Badge variant="outline" className="border-amber-200 bg-amber-50 text-[10px] text-amber-700 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300">
                  safe-mode drill
                </Badge>
              ) : null}
            </CardTitle>
            <CardDescription>
              Installing approved commit <span className="font-mono">{job.targetShortSha}</span> — started {job.startedAt ? fmtDT(job.startedAt) : "—"}.
              Production services may briefly become unavailable while they restart.
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 p-4 sm:p-6 sm:pt-3 lg:grid-cols-2">
            <StageList stages={job.stages} />
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Terminal className="h-3.5 w-3.5" aria-hidden /> Deployment log
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 gap-1 px-2 text-[11px]"
                  disabled={!job.logTail?.length}
                  onClick={() => void copyToClipboard(job.logTail.join("\n"), "Deployment log")}
                >
                  <Copy className="h-3 w-3" aria-hidden /> Copy log
                </Button>
              </div>
              <pre
                ref={logRef}
                className="max-h-72 overflow-y-auto whitespace-pre-wrap break-all rounded-lg border bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-200"
                aria-label="Live deployment log tail"
              >
                {job.logTail?.length ? job.logTail.join("\n") : "Waiting for runner output…"}
              </pre>
            </div>
          </CardContent>
        </Card>
      ) : null}

      {/* F/G. Terminal result banner (until acknowledged). */}
      {terminalBanner}

      {/* B. Service health monitor. */}
      <Card className="py-0">
        <CardHeader className="px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <Server className="h-4 w-4 text-teal-600 dark:text-teal-400" aria-hidden /> System health monitor
            {services ? (
              <Badge
                variant="outline"
                className={
                  services.productionHealthy
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-300"
                    : services.productionPaused && appHealthy
                      ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950/50 dark:text-amber-300"
                      : "border-red-200 bg-red-50 text-red-700 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300"
                }
              >
                {services.productionHealthy
                  ? "production healthy"
                  : services.productionPaused && appHealthy
                    ? "production paused for update"
                    : "production attention needed"}
              </Badge>
            ) : null}
          </CardTitle>
          <CardDescription>Application-level health checks (not just port availability) — auto-refreshes every 15 s.</CardDescription>
        </CardHeader>
        <CardContent className="p-4 sm:p-6 sm:pt-3">
          {servicesError && !services ? (
            <ErrorState message={servicesError} onRetry={() => void fetchServices()} />
          ) : !services ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {[0, 1, 2, 3].map((i) => (
                <div key={i} className="h-28 animate-pulse rounded-xl bg-muted/60" />
              ))}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {services.services.map((svc) => (
                <ServiceTile
                  key={svc.id}
                  svc={svc}
                  footer={
                    svc.id === "dev" ? (
                      <DevServerFooter
                        hold={devHold}
                        devOnline={devOnline}
                        memory={memory}
                        canDeploy={canDeploy}
                        now={now}
                        stopping={stopping}
                        resuming={resuming}
                        onStopClick={() => setStopOpen(true)}
                        onResumeClick={() => setResumeOpen(true)}
                      />
                    ) : svc.id === "chat" ? (
                      <AuxServiceFooter
                        name="Chat Hub"
                        hold={auxHolds?.chat ?? null}
                        running={chatOnline}
                        canDeploy={canDeploy}
                        now={now}
                        resuming={resumingId === "chat"}
                        onPauseClick={() => setPauseTarget("chat")}
                        onResumeClick={() => setResumeTarget("chat")}
                        impact="Chat goes offline for buyers & sellers while paused — it returns automatically after the deployment."
                      />
                    ) : svc.id === "scheduler" ? (
                      <AuxServiceFooter
                        name="Scheduler"
                        hold={auxHolds?.scheduler ?? null}
                        running={schedulerOnline}
                        canDeploy={canDeploy}
                        now={now}
                        resuming={resumingId === "scheduler"}
                        onPauseClick={() => setPauseTarget("scheduler")}
                        onResumeClick={() => setResumeTarget("scheduler")}
                        impact="Cron ticks (expiry sweeps, refunds, webhook retries) pause while held and catch up after resume."
                      />
                    ) : undefined
                  }
                />
              ))}
            </div>
          )}
          {/* Headroom strip — live pausable-service inventory + the master
              pause/resume controls (dev + chat + scheduler; the app on :3000
              is never pausable: it is the product itself). */}
          {services ? (
            <div className="mt-3 rounded-xl border bg-muted/20 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-semibold">
                  <Gauge className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" aria-hidden /> Deployment headroom
                </p>
                {canDeploy ? (
                  <div className="flex flex-wrap gap-2">
                    {anyPausableRunning ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1.5 text-xs"
                        onClick={() => setPauseTarget("all")}
                      >
                        <PauseCircle className="h-3 w-3" aria-hidden /> Pause all pausable
                      </Button>
                    ) : null}
                    {anyHeld ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 gap-1.5 text-xs"
                        onClick={() => setResumeTarget("all")}
                        disabled={resumingId === "all"}
                      >
                        {resumingId === "all" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
                        Resume all paused
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
                {memory ? (
                  <>
                    {fmtGB(memory.availableMb)} of {fmtGB(memory.totalMb)} memory free — release builds need ~2.6 GB at
                    peak.{" "}
                  </>
                ) : null}
                {pausable.length > 0 ? (
                  <>
                    Pausable now: {pausableSummary}.
                    {anyPausableRunning
                      ? ` Pausing everything frees ≈${fmtMB(totalPausableMb)} — services resume automatically when a deployment outcome is noted.`
                      : ""}
                  </>
                ) : null}
              </p>
            </div>
          ) : null}
          <div className="mt-3 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <span>Last probe {relativeAge(services?.checkedAt ?? null, now)}</span>
            <Button variant="ghost" size="sm" className="h-7 gap-1 px-2 text-[11px]" onClick={() => void fetchServices()} disabled={servicesLoading}>
              <RefreshCw className={servicesLoading ? "h-3 w-3 animate-spin" : "h-3 w-3"} aria-hidden /> Refresh
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* C. Update review. */}
      <Card className="py-0">
        <CardHeader className="px-4 pb-0 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            <ArrowUpCircle className="h-4 w-4 text-teal-600 dark:text-teal-400" aria-hidden /> Application updates
            {check?.degraded ? <StatusChip status="degraded" /> : check?.updateAvailable ? <StatusChip status="running" /> : <StatusChip status="delivered" />}
          </CardTitle>
          <CardDescription>
            {check ? (
              <>
                Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked {relativeAge(check.lastCheckAt, now)}
                {check.degraded ? " — comparison could not be completed reliably, no update is offered." : ""}
              </>
            ) : (
              "Connecting to GitHub…"
            )}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4 p-4 sm:p-6 sm:pt-3">
          {checkError && !check ? (
            <ErrorState message={checkError} onRetry={() => void runCheck()} />
          ) : !check ? (
            <div className="h-24 animate-pulse rounded-xl bg-muted/60" />
          ) : check.degraded ? (
            <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-3 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
              <div>
                <p className="font-medium">Update check unavailable</p>
                <p className="mt-0.5 text-xs">{check.degradedReason ?? "GitHub comparison failed."} No update will be offered while the check cannot complete reliably.</p>
              </div>
            </div>
          ) : !check.updateAvailable ? (
            <div className="flex items-center gap-2.5 rounded-xl border border-emerald-200 bg-emerald-50/70 px-3.5 py-3 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">
              <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden />
              <div>
                <p className="font-medium">You are up to date</p>
                <p className="mt-0.5 text-xs">
                  Production is running <span className="font-mono">{check.runningShortSha}</span> — the latest commit on {check.repo.branch}
                  {check.commitsBehind > 0 ? ` (note: the branch is ${check.commitsBehind} commit(s) BEHIND the running build — history rewrite? investigate before deploying)` : ""}.
                </p>
              </div>
            </div>
          ) : (
            <>
              <div className="grid gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-lg border p-2.5">
                  <p className="text-muted-foreground">Installed version</p>
                  <p className="mt-0.5 font-mono">{check.runningShortSha ?? "unknown"}</p>
                </div>
                <div className="rounded-lg border p-2.5">
                  <p className="text-muted-foreground">Latest available</p>
                  <p className="mt-0.5 font-mono">{check.latestShortSha}</p>
                </div>
                <div className="rounded-lg border p-2.5">
                  <p className="text-muted-foreground">Commits ahead</p>
                  <p className="mt-0.5 font-semibold text-teal-700 dark:text-teal-300">{pendingCount}</p>
                </div>
                <div className="rounded-lg border p-2.5">
                  <p className="text-muted-foreground">Branch</p>
                  <p className="mt-0.5 font-mono">{check.repo.branch}</p>
                </div>
              </div>
              <div>
                <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <Package className="h-3.5 w-3.5" aria-hidden /> Pending changes ({check.commits.length} shown, newest first)
                </p>
                <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
                  {check.commits.map((c) => (
                    <CommitRow key={c.sha} commit={c} />
                  ))}
                </div>
              </div>
              {canDeploy ? (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <Button className="min-h-[44px] gap-1.5" onClick={() => setConfirmOpen(true)} disabled={jobActive || !reviewedSha}>
                      <Rocket className="h-4 w-4" aria-hidden /> Deploy Update &amp; Restart Services
                    </Button>
                    <p className="text-xs text-muted-foreground">
                      Deploys exactly <span className="font-mono">{reviewedSha?.slice(0, 7)}</span> — the version you reviewed above.
                    </p>
                  </div>
                  {memoryHint}
                </div>
              ) : (
                <p className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                  Reviewing updates is available to all administrators. Deploying requires the <span className="font-mono">system.update</span>{" "}
                  capability (superadmin / operations).
                </p>
              )}
            </>
          )}
        </CardContent>
      </Card>

      {/* Deployment history. */}
      <Collapsible open={historyOpen} onOpenChange={setHistoryOpen}>
        <Card className="py-0">
          <CollapsibleTrigger asChild>
            <button type="button" className="flex w-full items-center justify-between gap-2 px-4 py-4 text-left sm:px-6" aria-expanded={historyOpen}>
              <span className="flex items-center gap-2 text-sm font-semibold">
                <History className="h-4 w-4 text-teal-600 dark:text-teal-400" aria-hidden /> Deployment history
                {history?.entries.length ? <Badge variant="outline" className="text-[10px]">{history.entries.length}</Badge> : null}
              </span>
              <ChevronDown className={`h-4 w-4 text-muted-foreground transition-transform ${historyOpen ? "rotate-180" : ""}`} aria-hidden />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="border-t">
              {!history || history.entries.length === 0 ? (
                <p className="px-4 py-4 text-sm text-muted-foreground sm:px-6">No deployments recorded yet.</p>
              ) : (
                <div className="max-h-96 overflow-y-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="sticky top-0 bg-muted/80 backdrop-blur">
                      <tr>
                        <th className="px-4 py-2 font-medium sm:px-6">Status</th>
                        <th className="px-2 py-2 font-medium">Target</th>
                        <th className="px-2 py-2 font-medium">When</th>
                        <th className="px-2 py-2 font-medium">Duration</th>
                        <th className="px-2 py-2 font-medium">Rollback</th>
                        <th className="px-2 py-2 font-medium">Mode</th>
                      </tr>
                    </thead>
                    <tbody>
                      {history.entries.map((h) => (
                        <tr key={h.jobId} className="border-t">
                          <td className="px-4 py-2 sm:px-6"><StatusChip status={h.status} /></td>
                          <td className="px-2 py-2 font-mono">{h.targetShortSha}</td>
                          <td className="px-2 py-2">{h.startedAt ? fmtDT(h.startedAt) : "—"}</td>
                          <td className="px-2 py-2">{fmtDuration(h.durationMs)}</td>
                          <td className="px-2 py-2 capitalize">{h.rollbackStatus}{h.restoredSha ? ` → ${h.restoredSha.slice(0, 7)}` : ""}</td>
                          <td className="px-2 py-2">{h.safeMode ? "drill" : "live"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </CollapsibleContent>
        </Card>
      </Collapsible>

      {/* D. Deployment confirmation (task §2-D): the admin consents to an
          EXACT plan — reviewed SHA pinned, services listed, downtime window,
          rollback promise, and the safe-mode posture spelled out. */}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(o) => !deploying && setConfirmOpen(o)}
        title="Deploy update & restart services?"
        description={`This installs commit ${check?.latestShortSha ?? "—"} — exactly the version you reviewed above. The new release is built and fully verified before anything live changes.`}
        confirmLabel={deploying ? "Starting…" : "Deploy now"}
        loading={deploying}
        onConfirm={() => void startDeploy()}
      >
        <div className="grid gap-2 text-xs sm:grid-cols-2">
          <div className="rounded-lg border p-2.5">
            <p className="text-muted-foreground">Exact commit to install</p>
            <p className="mt-0.5 break-all font-mono">{check?.latestSha ?? "—"}</p>
          </div>
          <div className="rounded-lg border p-2.5">
            <p className="text-muted-foreground">Commits included</p>
            <p className="mt-0.5">{check?.commits.length ?? 0}</p>
          </div>
          <div className="rounded-lg border p-2.5">
            <p className="text-muted-foreground">Services restarted</p>
            <p className="mt-0.5">App :3000 · Chat :3003 · Scheduler :3005</p>
          </div>
          <div className="rounded-lg border p-2.5">
            <p className="text-muted-foreground">Expected downtime</p>
            <p className="mt-0.5">~1–2 min during restart + health checks (the build runs before any restart)</p>
          </div>
        </div>
        <p className="flex items-start gap-2 rounded-lg border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
          If health checks fail after the switch, the previous release is restored automatically and re-verified — you will see the result either way.
        </p>
        {check?.safeMode ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            SAFE-MODE DRILL: the release is built for real, but activation and service restarts are simulated — the currently running services are not touched.
          </p>
        ) : null}
      </ConfirmDialog>

      {/* Stop dev server — the reason is REQUIRED and recorded with the hold;
          the supervisor will not restart :3002 until a deployment outcome is
          noted (or this is resumed manually). */}
      <ConfirmDialog
        open={stopOpen}
        onOpenChange={(o) => !stopping && setStopOpen(o)}
        title="Stop the development server?"
        description="It is stopped forcibly (SIGTERM, then SIGKILL) and the supervisor will NOT restart it until a deployment's outcome is noted — or you resume it. This frees ~1 GB of memory for the release build."
        confirmLabel={stopping ? "Stopping…" : "Stop dev server"}
        destructive
        loading={stopping}
        onConfirm={() => void stopDevServer()}
      >
        <div className="space-y-1.5">
          <label htmlFor="dev-stop-reason" className="text-xs font-medium">
            Reason <span className="text-red-600 dark:text-red-400">*</span> — recorded by the system
          </label>
          <Textarea
            id="dev-stop-reason"
            value={stopReason}
            onChange={(e) => setStopReason(e.target.value)}
            rows={3}
            maxLength={500}
            className="text-xs"
            placeholder="Why is the dev server being stopped?"
            aria-describedby="dev-stop-reason-hint"
          />
          <p id="dev-stop-reason-hint" className={`text-[11px] ${stopReason.trim().length < 8 ? "text-red-600 dark:text-red-400" : "text-muted-foreground"}`}>
            {stopReason.trim().length < 8
              ? "Provide a reason of at least 8 characters — the system acknowledges why the dev server was stopped."
              : `${stopReason.trim().length}/500 characters`}
          </p>
        </div>
      </ConfirmDialog>

      {/* Resume dev server — releases the hold; the supervisor restarts :3002. */}
      <ConfirmDialog
        open={resumeOpen}
        onOpenChange={(o) => !resuming && setResumeOpen(o)}
        title="Resume the development server?"
        description="This releases the hold. The supervisor restarts the dev server on :3002 within ~10–30 seconds (including warmup). Note: if a deployment is still running, restarting now reduces its build headroom."
        confirmLabel={resuming ? "Releasing…" : "Release hold & restart"}
        loading={resuming}
        onConfirm={() => void resumeDevServer()}
      />

      {/* Pause pausable services (chat / scheduler / “all” incl. the dev
          server) — the reason is REQUIRED and recorded with the holds; every
          heal path refuses to restart them until a deployment outcome is
          noted (or they are resumed manually). */}
      <ConfirmDialog
        open={pauseTarget != null}
        onOpenChange={(o) => {
          if (!o && !pausing) setPauseTarget(null);
        }}
        title={
          pauseTarget === "all"
            ? "Pause all pausable services?"
            : `Pause the ${pauseTarget === "chat" ? "chat hub" : "scheduler"} for the deployment?`
        }
        description="They are stopped forcibly (SIGTERM, then SIGKILL) with a hold that every heal path honors — nothing restarts them until a deployment's outcome is noted, or you resume manually. This frees memory headroom for the release build."
        confirmLabel={pausing ? "Pausing…" : "Pause services"}
        destructive
        loading={pausing}
        onConfirm={() => void pauseServices()}
      >
        <div className="space-y-2">
          <div className="rounded-lg border bg-muted/40 px-3 py-2.5 text-xs">
            {pauseTarget === "all" ? (
              <>
                <p className="font-medium">Scheduler first, then the chat hub, then the dev server:</p>
                <p className="mt-1 text-muted-foreground">
                  {pausableSummary} — ≈{fmtMB(totalPausableMb)} total.
                </p>
                <p className="mt-1.5 text-muted-foreground">
                  Chat goes offline for buyers &amp; sellers while paused; cron ticks (expiry sweeps, refunds, webhook
                  retries) pause and catch up after resume.
                </p>
              </>
            ) : pauseTarget === "chat" ? (
              <p>
                Chat goes offline for buyers &amp; sellers while paused — it returns automatically once the deployment
                outcome is noted (~40 MB freed).
              </p>
            ) : (
              <p>
                Cron ticks (expiry sweeps, refunds, webhook retries) pause while held and catch up after resume
                (~30 MB freed).
              </p>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="svc-pause-reason" className="text-xs font-medium">
              Reason <span className="text-red-600 dark:text-red-400">*</span> — recorded by the system
            </label>
            <Textarea
              id="svc-pause-reason"
              value={pauseReason}
              onChange={(e) => setPauseReason(e.target.value)}
              rows={3}
              maxLength={500}
              className="text-xs"
              placeholder="Why are the services being paused?"
              aria-describedby="svc-pause-reason-hint"
            />
            <p
              id="svc-pause-reason-hint"
              className={`text-[11px] ${pauseReason.trim().length < 8 ? "text-red-600 dark:text-red-400" : "text-muted-foreground"}`}
            >
              {pauseReason.trim().length < 8
                ? "Provide a reason of at least 8 characters — the system acknowledges why the services were paused."
                : `${pauseReason.trim().length}/500 characters`}
            </p>
          </div>
        </div>
      </ConfirmDialog>

      {/* Resume paused services — releases the hold(s) and revives them. */}
      <ConfirmDialog
        open={resumeTarget != null}
        onOpenChange={(o) => {
          if (!o && !resumingId) setResumeTarget(null);
        }}
        title={
          resumeTarget === "all"
            ? "Resume all paused services?"
            : `Resume the ${resumeTarget === "chat" ? "chat hub" : "scheduler"}?`
        }
        description="This releases the hold(s) and starts the services immediately — the chat hub and scheduler come back within seconds; the dev server takes ~10–30 seconds (including warmup). If a deployment is still running, restarting now reduces its build headroom."
        confirmLabel={resumingId ? "Resuming…" : "Release hold & restart"}
        loading={!!resumingId}
        onConfirm={() => {
          if (resumeTarget) void resumeServices(resumeTarget);
        }}
      />
    </div>
  );
}
