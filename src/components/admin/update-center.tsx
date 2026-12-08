"use client";
// ============================================================================
// UpdateCenterView — the Admin "System Update Center" (production update
// pipeline UI), rendered as the "SYSTEM HEALTH STATUS" HUD console.
//
// Visual language (operator design reference, 2026-12-09): futuristic angled
// segmented sci-fi/cyberpunk framing — dark navy console panel on the light
// platform page, cyan circuit-trace trim, trapezoid title banner, chamfered
// buttons (see src/components/admin/hud.tsx which owns the visual kit).
//
// Console layout (mirrors the reference photo):
//   HudHeader  — trim strip: [OVERVIEW][INFRASTRUCTURE] SYSTEM HEALTH STATUS
//                [DEPLOYMENTS][METRICS ANALYSIS] — functional view switches
//   OVERVIEW   — 6 live KPI cards · APPLICATION UPDATES STATUS (live response
//                chart + MEM/NODES/ROOM gauges) · DEPLOYMENT HISTORY table ·
//                COMMIT CHANGED LIST cards
//   INFRASTRUCTURE — app :3000 / dev :3002 / chat :3003 / scheduler :3005
//                tiles with per-service pause/resume (deployment-headroom
//                holds) + the headroom strip with the master pause/resume
//   DEPLOYMENTS   — update review + deploy action + live 9-stage progress +
//                terminal log + full history
//   METRICS ANALYSIS — large live chart + gauges + probe details
//
// Behaviour contracts preserved verbatim from the previous implementation:
//   • Service probes are application-level (not just port availability);
//     a DOWN dev server reads as red DOWN, a held chat/scheduler reads as
//     amber "Paused (held)" with the auto-resume promise.
//   • Reconnection (task §6): polls /api/admin/updates/status at 2 s while a
//     job is active; on error doubles the interval (max 15 s) and shows the
//     "SYSTEM RESTARTING" strip WITHOUT treating the failure as an auth
//     error. The active job id persists in localStorage; a refresh resumes
//     monitoring from server state.
//   • RBAC: moderator = read-only; deploy/pause/resume/acknowledge require
//     the system.update capability (enforced SERVER-side; the UI mirrors
//     lib/admin-caps.ts so it never offers what the API would reject).
// ============================================================================
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  Copy,
  ExternalLink,
  Gauge as GaugeIcon,
  History,
  Loader2,
  MinusCircle,
  Package,
  PauseCircle,
  Play,
  PowerOff,
  RefreshCw,
  Rocket,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Undo2,
  XCircle,
  CheckCircle2,
} from "lucide-react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Textarea } from "@/components/ui/textarea";
import { apiGet, apiSend } from "./use-api";
import { useApp } from "@/lib/app-store";
import { roleHasCap } from "@/lib/admin-caps";
import { ConfirmDialog, PageHeader, fmtDT } from "./ui-bits";
import {
  F_HUD,
  HUD,
  HudBadge,
  HudButton,
  HudCard,
  HudChart,
  HudConsole,
  HudDot,
  HudGauge,
  HudHeader,
  HudKV,
  HudPanel,
  hudTable,
  type HudSeries,
} from "./hud";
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

/** "2H 14M" / "14M 32S" compact uptime for the app KPI card. */
function fmtUp(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (h > 0) return `${h}H ${m}M`;
  if (m > 0) return `${m}M ${Math.floor(sec % 60)}S`;
  return `${Math.floor(sec)}S`;
}

function fmtClock(t: number): string {
  return new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

async function copyToClipboard(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  } catch {
    toast.error("Copy failed", { description: "Select the text and copy manually." });
  }
}

function fmtGB(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** MB-aware formatter for the headroom strip (stays in MB below 1 GB). */
function fmtMB(mb: number): string {
  return mb >= 1024 ? fmtGB(mb) : `${Math.max(1, Math.round(mb))} MB`;
}

/** Live sample point for the response chart (one per services poll). */
interface LatencyPoint {
  t: number;
  app: number | null;
  dev: number | null;
  chat: number | null;
  scheduler: number | null;
}

const MAX_CHART_POINTS = 48; // ~12 minutes at the 15 s poll cadence

/* ------------------------------------------------- service status mapping */

const SERVICE_STATUS_LABEL: Record<UpdateServiceStatus["status"], string> = {
  online: "Online",
  held: "Paused (held)",
  degraded: "Degraded",
  offline: "Offline",
  // Legacy value (no longer produced): a down dev server must read as DOWN.
  expected_offline: "Offline",
  unknown: "Unknown",
};

function statusTone(s: UpdateServiceStatus["status"]): "green" | "amber" | "red" | "dim" {
  if (s === "online") return "green";
  if (s === "held" || s === "degraded") return "amber";
  if (s === "offline" || s === "expected_offline") return "red";
  return "dim";
}

function dotTone(s: UpdateServiceStatus["status"]): "green" | "amber" | "red" | "dim" {
  return statusTone(s);
}

/* -------------------------------------------------------- HUD callouts */

/** Amber in-console callout (hold banners, advisories). */
function HudNote({
  tone = "amber",
  icon,
  title,
  children,
}: {
  tone?: "amber" | "green" | "red" | "cyan";
  icon?: ReactNode;
  title?: ReactNode;
  children: ReactNode;
}) {
  const skins: Record<string, string> = {
    amber: "border-[#f5a623]/45 bg-[#241a09]/60 text-[#ffd28a]",
    green: "border-[#4ce87a]/40 bg-[#0c2318]/60 text-[#a9f2c1]",
    red: "border-[#ff5d5d]/50 bg-[#281013]/60 text-[#ffadad]",
    cyan: "border-[#3fc6f0]/40 bg-[#0c2338]/60 text-[#a8e2fa]",
  };
  return (
    <div className={`border px-3 py-2.5 ${skins[tone]}`}>
      {title ? (
        <p className={`${F_HUD} flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-[0.12em]`}>
          {icon}
          {title}
        </p>
      ) : null}
      <div className={`${F_HUD} mt-1 space-y-1 text-[11px] leading-relaxed tracking-[0.02em] text-[#d9c9a8]`}>{children}</div>
    </div>
  );
}

/** In-console error state with a retry action. */
function HudError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border border-[#ff5d5d]/50 bg-[#281013]/60 px-3.5 py-3">
      <p className={`${F_HUD} flex items-start gap-2 text-[12px] text-[#ffadad]`}>
        <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden /> {message}
      </p>
      <HudButton size="sm" onClick={onRetry}>
        Retry
      </HudButton>
    </div>
  );
}

/* ------------------------------------------------------------- service tile */

function HudServiceTile({ svc, footer }: { svc: UpdateServiceStatus; footer?: ReactNode }) {
  return (
    <div className="relative flex flex-col border border-[#1b4a66]/70 bg-[linear-gradient(180deg,#0d2135_0%,#0b1d2f_100%)] p-3.5">
      <span aria-hidden className="absolute left-0 top-0 h-2 w-2 border-l border-t border-[#5bd6ff]/80" />
      <span aria-hidden className="absolute right-0 top-0 h-2 w-2 border-r border-t border-[#5bd6ff]/80" />
      <span aria-hidden className="absolute bottom-0 left-0 h-2 w-2 border-b border-l border-[#5bd6ff]/80" />
      <span aria-hidden className="absolute bottom-0 right-0 h-2 w-2 border-b border-r border-[#5bd6ff]/80" />
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <HudDot tone={dotTone(svc.status)} pulse={svc.status === "online"} />
          <div className="min-w-0">
            <p className={`${F_HUD} truncate text-[13px] font-semibold tracking-[0.04em] text-[#eaf7ff]`}>{svc.name}</p>
            <p className={`${F_HUD} text-[10px] tracking-[0.14em] text-[#7a99ad]`}>PORT {svc.port}</p>
          </div>
        </div>
        <HudBadge tone={statusTone(svc.status)} className="shrink-0">
          {SERVICE_STATUS_LABEL[svc.status]}
        </HudBadge>
      </div>
      <p
        className={`${F_HUD} mt-2 line-clamp-2 min-h-[28px] text-[10.5px] leading-snug text-[#8fb0c5]`}
        title={svc.detail}
      >
        {svc.detail}
      </p>
      <div className={`${F_HUD} mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] tracking-[0.08em] text-[#7a99ad]`}>
        {svc.latencyMs != null ? <span className="text-[#bfe7fa]">{svc.latencyMs} MS</span> : null}
        <span>{svc.checkedAt ? fmtDT(svc.checkedAt) : "—"}</span>
      </div>
      {svc.warning ? (
        <div className="mt-2">
          <HudNote tone="amber" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />} title={null}>
            {svc.warning}
          </HudNote>
        </div>
      ) : null}
      {footer ? <div className="mt-2.5 space-y-2 border-t border-[#1a3350]/80 pt-2.5">{footer}</div> : null}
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
  // 1. ACTIVE hold — the held banner + resume control (checked FIRST: a
  //    hold record can exist while inactive — released by resume or a
  //    deployment outcome — and must not shadow the states below).
  if (hold?.active) {
    return (
      <>
        <HudNote tone="amber" icon={<PauseCircle className="h-3 w-3 shrink-0" aria-hidden />} title="Held — the supervisor will not restart it">
          {hold.reason ? <p>“{hold.reason}”</p> : null}
          <p className="text-[#d9c9a8]/80">
            {hold.requestedBy ? `by ${hold.requestedBy} · ` : ""}
            {hold.requestedAt ? relativeAge(hold.requestedAt, now) : ""}
          </p>
          {hold.jobId ? (
            <p>
              Linked to deployment <span className="font-mono text-[#ffd28a]">{hold.jobId}</span> — it stays down until that
              deployment&apos;s outcome is noted.
            </p>
          ) : (
            <p>It stays down until a deployment outcome is noted (success or failure) — or until resumed manually.</p>
          )}
        </HudNote>
        {canDeploy ? (
          <HudButton size="sm" className="w-full" onClick={onResumeClick} disabled={resuming}>
            {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
            {resuming ? "Releasing hold…" : "Resume Dev Server"}
          </HudButton>
        ) : null}
      </>
    );
  }

  // 2. OFFLINE with no active hold (never started, crashed, or the hold
  //    was released and the revival has not landed yet) — guidance + a
  //    direct Start. The resume path is idempotent and spawns the dev
  //    supervisor when its keeper is missing, so this button ALWAYS works.
  if (!devOnline) {
    return (
      <>
        {hold?.releaseKind === "deployment-outcome" && hold.deploymentOutcome ? (
          <p className={`${F_HUD} text-[10.5px] leading-snug text-[#8fb0c5]`}>
            Deployment outcome noted — <span className="font-semibold text-[#eaf7ff]">{hold.deploymentOutcome.status}</span>{" "}
            (job <span className="font-mono">{hold.deploymentOutcome.jobId}</span>) — hold released{" "}
            {hold.releasedAt ? relativeAge(hold.releasedAt, now) : ""}. The dev server is restarting automatically…
          </p>
        ) : (
          <p className={`${F_HUD} text-[10.5px] leading-snug text-[#8fb0c5]`}>
            Offline — no hold is active. The dev supervisor normally brings it back within ~30 s; if it stays down, start
            it now or check supervisor.log.
          </p>
        )}
        {canDeploy ? (
          <HudButton size="sm" className="w-full" onClick={onResumeClick} disabled={resuming}>
            {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
            {resuming ? "Starting…" : "Start Dev Server"}
          </HudButton>
        ) : null}
      </>
    );
  }

  // 3. Online + outcome-noted hold — the outcome note + the Stop control.
  if (hold?.releaseKind === "deployment-outcome" && hold.deploymentOutcome) {
    return (
      <>
        <p className={`${F_HUD} text-[10.5px] leading-snug text-[#8fb0c5]`}>
          Deployment outcome noted — <span className="font-semibold text-[#eaf7ff]">{hold.deploymentOutcome.status}</span> (job{" "}
          <span className="font-mono">{hold.deploymentOutcome.jobId}</span>,{" "}
          <span className="font-mono">{hold.deploymentOutcome.targetShortSha}</span>) — hold released{" "}
          {hold.releasedAt ? relativeAge(hold.releasedAt, now) : ""}. The dev server is back online.
        </p>
        {canDeploy ? (
          <HudButton size="sm" variant="danger" className="w-full" onClick={onStopClick} disabled={stopping}>
            <PowerOff className="h-3 w-3" aria-hidden /> Stop Dev Server
          </HudButton>
        ) : null}
      </>
    );
  }

  // 4. Plain online — the Stop control + the low-memory advisory.
  if (devOnline) {
    return (
      <>
        {canDeploy ? (
          <HudButton size="sm" variant="danger" className="w-full" onClick={onStopClick} disabled={stopping}>
            <PowerOff className="h-3 w-3" aria-hidden /> Stop Dev Server
          </HudButton>
        ) : null}
        {memory && memory.availableMb < 2600 ? (
          <HudNote tone="amber" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />}>
            Only {fmtGB(memory.availableMb)} free — the release build needs ~2.6 GB. Stopping the dev server frees ~1 GB.
          </HudNote>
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
        <HudNote tone="amber" icon={<PauseCircle className="h-3 w-3 shrink-0" aria-hidden />} title="Paused — held for deployment headroom">
          {hold.reason ? <p>“{hold.reason}”</p> : null}
          <p className="text-[#d9c9a8]/80">
            {hold.requestedBy ? `by ${hold.requestedBy} · ` : ""}
            {hold.requestedAt ? relativeAge(hold.requestedAt, now) : ""}
          </p>
          {hold.jobId ? (
            <p>
              Linked to deployment <span className="font-mono text-[#ffd28a]">{hold.jobId}</span> — it resumes when that
              deployment’s outcome is noted.
            </p>
          ) : (
            <p>It resumes automatically when a deployment outcome is noted — or you can resume it manually below.</p>
          )}
        </HudNote>
        {canDeploy ? (
          <HudButton size="sm" className="w-full" onClick={onResumeClick} disabled={resuming}>
            {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
            {resuming ? "Resuming…" : `Resume ${name}`}
          </HudButton>
        ) : null}
      </>
    );
  }

  if (running) {
    return (
      <>
        {canDeploy ? (
          <HudButton size="sm" className="w-full" onClick={onPauseClick}>
            <PauseCircle className="h-3 w-3" aria-hidden /> Pause for deployment
          </HudButton>
        ) : null}
        <p className={`${F_HUD} text-[10.5px] leading-snug text-[#7a99ad]`}>{impact}</p>
      </>
    );
  }

  // Down WITHOUT a hold (crashed / never started) — offer a start.
  return canDeploy ? (
    <HudButton size="sm" className="w-full" onClick={onResumeClick} disabled={resuming}>
      {resuming ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
      {resuming ? "Starting…" : `Start ${name}`}
    </HudButton>
  ) : (
    <p className={`${F_HUD} text-[10.5px] leading-snug text-[#7a99ad]`}>Not running — an administrator can start it from here.</p>
  );
}

/* ------------------------------------------------------------- changelog */

/** Derives the photo-style component badge (FE-MAIN / BE-CORE / CHAT-HUB /
 *  CRON-RAIL) from the commit's touched files. */
function commitBadge(c: UpdateCommitInfo): string {
  const files = c.sampleFiles.join("\n").toLowerCase();
  if (files.includes("chat-service") || files.includes("chat-hub") || files.includes("socket")) return "CHAT-HUB";
  if (files.includes("expiry-scheduler") || files.includes("cron")) return "CRON-RAIL";
  if (files.includes("src/components") || files.includes("src/app") || files.includes("css") || files.includes("homepage")) {
    return "FE-MAIN";
  }
  return "BE-CORE";
}

/** Compact commit card (photo's COMMIT CHANGED LIST row). */
function CommitCard({ commit }: { commit: UpdateCommitInfo }) {
  const firstLine = commit.message.split("\n")[0];
  return (
    <a
      href={commit.url}
      target="_blank"
      rel="noreferrer"
      className="group relative block border border-[#1b4a66]/70 bg-[linear-gradient(180deg,#0d2135_0%,#0b1d2f_100%)] p-3 transition-colors hover:border-[#4fb3dd]"
      aria-label={`View commit ${commit.shortSha} on GitHub`}
    >
      <span aria-hidden className="absolute left-0 top-0 h-2 w-2 border-l border-t border-[#5bd6ff]/80" />
      <span aria-hidden className="absolute bottom-0 right-0 h-2 w-2 border-b border-r border-[#5bd6ff]/80" />
      <div className="flex items-center justify-between gap-2">
        <HudBadge tone="cyan">{commitBadge(commit)}</HudBadge>
        <ExternalLink className="h-3 w-3 text-[#7a99ad] transition-colors group-hover:text-[#6fdcff]" aria-hidden />
      </div>
      <p className={`${F_HUD} mt-2 text-[11px] tracking-[0.08em] text-[#8fdcff]`}>SHA: {commit.shortSha}</p>
      <p className={`${F_HUD} mt-1 line-clamp-2 min-h-[30px] text-[12px] font-medium leading-snug text-[#dfeaf2]`}>{firstLine}</p>
      <p className={`${F_HUD} mt-1.5 text-[10px] tracking-[0.06em] text-[#7a99ad]`}>
        Author: {commit.author} | {fmtDT(commit.committedAt)}
      </p>
    </a>
  );
}

/** Expandable commit row (DEPLOYMENTS tab review list). */
function CommitRow({ commit }: { commit: UpdateCommitInfo }) {
  const firstLine = commit.message.split("\n")[0];
  const rest = commit.message.split("\n").slice(1).join("\n").trim();
  const files = commit.files;
  return (
    <Collapsible className="border border-[#1b4a66]/60 bg-[#0c1f33]/60">
      <CollapsibleTrigger className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-[#123049]/50 disabled:opacity-60">
        <ChevronDown
          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#7a99ad] transition-transform data-[state=open]:rotate-180"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <p className={`${F_HUD} truncate text-[12.5px] font-medium text-[#dfeaf2]`}>{firstLine}</p>
          <p className={`${F_HUD} mt-0.5 flex flex-wrap items-center gap-x-2 text-[10.5px] text-[#7a99ad]`}>
            <span className="font-mono text-[#8fdcff]">{commit.shortSha}</span>
            <span>{commit.author}</span>
            <span>{fmtDT(commit.committedAt)}</span>
            {files.added + files.modified + files.deleted > 0 ? (
              <span className="text-[#5c7d94]">
                +{files.added} ~{files.modified} −{files.deleted}
              </span>
            ) : null}
          </p>
        </div>
        <a
          href={commit.url}
          target="_blank"
          rel="noreferrer"
          className="mt-0.5 shrink-0 text-[#7a99ad] transition-colors hover:text-[#6fdcff]"
          aria-label={`View commit ${commit.shortSha} on GitHub`}
          onClick={(e) => e.stopPropagation()}
        >
          <ExternalLink className="h-3.5 w-3.5" aria-hidden />
        </a>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-[#1a3350]/70 px-3 py-2.5">
        {rest ? (
          <pre className="mb-2 max-h-32 overflow-y-auto whitespace-pre-wrap border border-[#1a3350]/70 bg-[#081522]/80 p-2 font-mono text-[10.5px] leading-relaxed text-[#9fc3d8]">
            {rest}
          </pre>
        ) : null}
        {commit.sampleFiles.length > 0 ? (
          <ul className="max-h-32 space-y-0.5 overflow-y-auto font-mono text-[10.5px] text-[#7a99ad]">
            {commit.sampleFiles.map((f, i) => (
              <li key={i} className="truncate">
                {f}
              </li>
            ))}
          </ul>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

/* ----------------------------------------------------------- stage stepper */

function StageIcon({ st }: { st: UpdateStageState }) {
  if (st.status === "in_progress") return <Loader2 className="h-4 w-4 shrink-0 animate-spin text-[#6fdcff]" aria-hidden />;
  if (st.status === "completed") return <CheckCircle2 className="h-4 w-4 shrink-0 text-[#4ce87a]" aria-hidden />;
  if (st.status === "failed") return <XCircle className="h-4 w-4 shrink-0 text-[#ff5d5d]" aria-hidden />;
  if (st.status === "skipped") return <MinusCircle className="h-4 w-4 shrink-0 text-[#5c7d94]" aria-hidden />;
  return <Clock className="h-4 w-4 shrink-0 text-[#4a6c84]" aria-hidden />;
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
                st.status === "completed" ? "bg-[#2c7a52]" : "bg-[#1a3350]"
              }`}
            />
          ) : null}
          <StageIcon st={st} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <p className={`${F_HUD} text-[12.5px] font-semibold tracking-[0.04em] ${st.status === "pending" ? "text-[#7a99ad]/70" : "text-[#dfeaf2]"}`}>
                {st.label}
              </p>
              {st.simulated ? <HudBadge tone="amber">simulated</HudBadge> : null}
            </div>
            {st.message ? <p className="mt-0.5 line-clamp-2 text-[11px] text-[#8fb0c5]">{st.message}</p> : null}
            {st.startedAt ? (
              <p className="mt-0.5 text-[10px] text-[#5c7d94]">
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

/* --------------------------------------------------- deployment history row */

function historyStatusTone(status: string): { tone: "green" | "amber" | "red" | "dim"; label: string } {
  if (status === "succeeded") return { tone: "green", label: "SUCCESS" };
  if (status === "failed_rolled_back") return { tone: "amber", label: "ROLLED BACK" };
  if (status === "rollback_failed") return { tone: "red", label: "ROLLBACK FAILED" };
  if (status === "failed") return { tone: "red", label: "FAILED" };
  if (status === "running" || status === "queued" || status === "verifying") return { tone: "amber", label: "RUNNING" };
  if (status === "cancelled") return { tone: "dim", label: "CANCELLED" };
  return { tone: "dim", label: status.replace(/_/g, " ").toUpperCase() };
}

function HistoryTable({ entries, maxRows }: { entries: UpdateHistoryData["entries"]; maxRows?: number }) {
  const rows = maxRows ? entries.slice(0, maxRows) : entries;
  return (
    <div className={`overflow-y-auto ${maxRows ? "max-h-[300px]" : "max-h-[420px]"} [scrollbar-width:thin] [scrollbar-color:rgba(63,198,240,0.4)_transparent]`}>
      <table className={hudTable.table}>
        <thead className="sticky top-0 z-10">
          <tr>
            <th className={hudTable.th}>Environment</th>
            <th className={hudTable.th}>Commit / Revision</th>
            <th className={hudTable.th}>Status / Timestamp</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((h) => {
            const s = historyStatusTone(h.status);
            return (
              <tr key={h.jobId}>
                <td className={hudTable.td}>
                  Production
                  {h.safeMode ? <span className="ml-1.5 text-[9.5px] text-[#7a99ad]">(drill)</span> : null}
                </td>
                <td className={hudTable.td}>
                  <span className="font-mono text-[#8fdcff]">{h.targetShortSha}</span>
                  <span className="ml-1.5 text-[10px] text-[#7a99ad]">
                    {fmtDuration(h.durationMs)} · {h.safeMode ? "simulated restart" : "live restart"}
                  </span>
                </td>
                <td className={hudTable.td}>
                  <HudBadge tone={s.tone}>{s.label}</HudBadge>
                  <span className="ml-2 text-[10.5px] text-[#7a99ad]">{h.startedAt ? fmtDT(h.startedAt) : "—"}</span>
                </td>
              </tr>
            );
          })}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={3} className="p-3.5">
                <div className="border border-dashed border-[#2a6488]/60 bg-[#0c1f33]/40 px-3.5 py-6 text-center">
                  <p className={`${F_HUD} text-[11.5px] text-[#8fb0c5]`}>No deployments recorded yet — the first deploy will be listed here.</p>
                  <p className={`${F_HUD} mt-1 text-[10px] tracking-[0.1em] text-[#5c7d94]`}>ENVIRONMENT · COMMIT · STATUS / TIMESTAMP</p>
                </div>
              </td>
            </tr>
          ) : null}
        </tbody>
      </table>
    </div>
  );
}

/* ------------------------------------------------------------- main view */

type HudTabId = "overview" | "infrastructure" | "deployments" | "metrics";

export function UpdateCenterView() {
  const me = useApp((s) => s.me);
  // MeState is a discriminated union — .admin only exists on loaded members.
  const role = me.loaded && me.admin ? me.admin.role : "";
  const canDeploy = roleHasCap(role, "system.update");

  const now = useNow();

  // HUD console tab (auto-switches to the live deployment view when a job
  // starts, unless the operator has navigated manually since mount).
  const [tab, setTab] = useState<HudTabId>("overview");
  const manualTabRef = useRef(false);
  const handleTab = useCallback((id: HudTabId) => {
    manualTabRef.current = true;
    setTab(id);
  }, []);

  // Service board (light, polled).
  const [services, setServices] = useState<UpdateServicesData | null>(null);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [servicesError, setServicesError] = useState<string | null>(null);

  // Live response history for the console chart (one point per services poll).
  const [latency, setLatency] = useState<LatencyPoint[]>([]);

  // App process stats from the public liveness route (no DB) — powers the
  // production KPI card's RSS / event-loop-lag / uptime sub-stats.
  const [liveStats, setLiveStats] = useState<{
    rssMb: number;
    heapUsedMb: number;
    uptimeSec: number;
    eventLoopLagP95Ms: number;
  } | null>(null);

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
      // Append a chart sample (null for any service not answering).
      const find = (id: string) => data.services.find((s) => s.id === id);
      setLatency((prev) =>
        [
          ...prev,
          {
            t: Date.now(),
            app: find("app")?.latencyMs ?? null,
            dev: find("dev")?.latencyMs ?? null,
            chat: find("chat")?.latencyMs ?? null,
            scheduler: find("scheduler")?.latencyMs ?? null,
          },
        ].slice(-MAX_CHART_POINTS)
      );
    } catch (e) {
      setServicesError(e instanceof Error ? e.message : "Service probe failed");
    } finally {
      setServicesLoading(false);
    }
  }, []);

  const fetchLive = useCallback(async () => {
    try {
      const res = await fetch("/api/health/live", { cache: "no-store" });
      if (!res.ok) return;
      const json = (await res.json()) as { data?: { rssMb: number; heapUsedMb: number; uptimeSec: number; eventLoopLagP95Ms: number } };
      if (json?.data) setLiveStats(json.data);
    } catch {
      /* liveness is supplementary — silent */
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
    void fetchLive();
    void runCheck();
    void fetchHistory();
    void pollStatus();
  }, [fetchServices, fetchLive, runCheck, fetchHistory, pollStatus]);

  // Service board refresh (15 s).
  useEffect(() => {
    const t = setInterval(() => {
      void fetchServices();
      void fetchLive();
    }, 15_000);
    return () => clearInterval(t);
  }, [fetchServices, fetchLive]);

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

  // Auto-switch to the live deployment view when a job starts (unless the
  // operator navigated manually). Resets when the job ends.
  useEffect(() => {
    if (jobActive) {
      if (!manualTabRef.current) setTab("deployments");
    } else {
      manualTabRef.current = false;
    }
  }, [jobActive]);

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
      manualTabRef.current = false; // let the auto-switch surface the live view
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
  const app = services?.services.find((s) => s.id === "app") ?? null;
  const dev = services?.services.find((s) => s.id === "dev") ?? null;
  const chat = services?.services.find((s) => s.id === "chat") ?? null;
  const scheduler = services?.services.find((s) => s.id === "scheduler") ?? null;
  const devOnline = dev?.status === "online";

  // Pausable-services context: holds + live snapshot for the headroom strip.
  const auxHolds = services?.serviceHolds ?? null;
  const pausable: PausableServiceSnapshot[] = services?.pausable ?? [];
  const chatOnline = chat?.status === "online";
  const schedulerOnline = scheduler?.status === "online";
  const appHealthy = app?.healthy ?? false;
  const anyPausableRunning = pausable.some((p) => p.running);
  const anyHeld = pausable.some((p) => p.held);
  const totalPausableMb = pausable.filter((p) => p.running).reduce((a, p) => a + (p.rssMb ?? 0), 0);
  const pausableSummary = pausable
    .map((p) => `${p.name} ${p.held ? "(already paused)" : p.running && p.rssMb ? `~${fmtMB(p.rssMb)}` : p.running ? "(running)" : "(down)"}`)
    .join(" · ");

  // Node counts for the ACTIVE NODE COUNT KPI.
  const totalNodes = services?.services.length ?? 0;
  const onlineNodes = services?.services.filter((s) => s.status === "online").length ?? 0;
  const heldNodes = services?.services.filter((s) => s.status === "held").length ?? 0;
  const downNodes = services?.services.filter((s) => s.status === "offline" || s.status === "degraded" || s.status === "expected_offline").length ?? 0;

  // Chart series + labels (live probe history).
  const chartSeries: HudSeries[] = useMemo(
    () => [
      { label: "App", color: HUD.teal, values: latency.map((p) => p.app) },
      { label: "Chat", color: "#5fe08a", values: latency.map((p) => p.chat) },
      { label: "Scheduler", color: HUD.orange, values: latency.map((p) => p.scheduler) },
      { label: "Dev", color: HUD.yellow, values: latency.map((p) => p.dev) },
    ],
    [latency]
  );
  const chartLabels = useMemo(
    () => latency.map((p, i) => (i % 4 === 0 || i === latency.length - 1 ? fmtClock(p.t) : "")),
    [latency]
  );

  // Donut gauges (MEM used / NODES online / HEADROOM free).
  const memPct = memory ? Math.round(((memory.totalMb - memory.availableMb) / memory.totalMb) * 1000) / 10 : 0;
  const nodesPct = totalNodes > 0 ? Math.round((onlineNodes / totalNodes) * 1000) / 10 : 0;
  const roomPct = memory ? Math.round((memory.availableMb / memory.totalMb) * 1000) / 10 : 0;

  /** Build-headroom advisory next to the Deploy action: the 2026-12-08
   *  deployment was OOM-killed (exit 137) with the whole stack resident. */
  const memoryHint = useMemo(() => {
    if (!check?.updateAvailable || !memory) return null;
    const low = memory.availableMb < 2600;
    if (!low) {
      return (
        <HudNote tone="green" icon={<ShieldCheck className="h-3 w-3 shrink-0" aria-hidden />}>
          Build headroom: <span className="font-semibold text-[#a9f2c1]">{fmtGB(memory.availableMb)} free</span> — enough for the
          release build (~2.6 GB peak).
        </HudNote>
      );
    }
    return (
      <HudNote tone="amber" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />}>
        Only <span className="font-semibold text-[#ffd28a]">{fmtGB(memory.availableMb)} free</span> — the release build needs ~2.6 GB
        and can be OOM-killed without headroom.{" "}
        {devOnline
          ? `Use “Pause all pausable” in the Infrastructure view to free ≈${fmtMB(totalPausableMb > 0 ? totalPausableMb : 1100)} — services resume automatically once the deployment outcome is noted.`
          : devHold?.active
            ? "The dev server is already paused — pausing the chat hub and scheduler (Infrastructure view) frees a little more and quietens cron activity during the build."
            : "Consider pausing non-essential services before deploying (Infrastructure view)."}
      </HudNote>
    );
  }, [check?.updateAvailable, memory, devOnline, devHold, totalPausableMb]);

  /* -------------------------------------------------- KPI cards (overview) */

  function kpiValue(svc: UpdateServiceStatus | null, held: boolean, heldLabel = "HELD"): { value: ReactNode; tone: "green" | "amber" | "red" | "dim" } {
    if (!svc) return { value: "—", tone: "dim" };
    if (svc.status === "online") return { value: `${svc.latencyMs ?? "—"} MS`, tone: "green" };
    if (held || svc.status === "held") return { value: heldLabel, tone: "amber" };
    if (svc.status === "degraded") return { value: "DEGRADED", tone: "amber" };
    return { value: "OFFLINE", tone: "red" };
  }

  const kpiCards = useMemo(() => {
    const appV = kpiValue(app, false);
    const devV = kpiValue(dev, !!devHold?.active);
    const chatV = kpiValue(chat, !!auxHolds?.chat?.active);
    const schedV = kpiValue(scheduler, !!auxHolds?.scheduler?.active, "HELD");
    return [
      {
        label: "Production App Server",
        value: appV.value,
        tone: appV.tone,
        lines: [
          liveStats ? `RSS ${Math.round(liveStats.rssMb)} MB · LAG ${liveStats.eventLoopLagP95Ms?.toFixed?.(1) ?? "—"} MS` : "PROBE /api/health/live",
          `UPTIME ${fmtUp(liveStats?.uptimeSec)} · PORT 3000`,
        ],
      },
      {
        label: "Development Server",
        value: devV.value,
        tone: devV.tone,
        lines: [
          dev?.status === "online" ? "RUNNING — STOP FOR PROD POSTURE" : devHold?.active ? "HELD FOR HEADROOM · PORT 3002" : "PORT 3002",
          "SUPERVISOR WATCHES :3002",
        ],
      },
      {
        label: "Chat Hub Server",
        value: chatV.value,
        tone: chatV.tone,
        lines: [chat?.status === "online" ? "SOCKET.IO HANDSHAKE OK" : "BUYER/SELLER CHAT PAUSED", "PORT 3003"],
      },
      {
        label: "Scheduler · Cron Rail",
        value: schedV.value,
        tone: schedV.tone,
        lines: [scheduler?.status === "online" ? "HEARTBEAT FRESH · 12 RAILS" : "CRON TICKS PAUSED", "PORT 3005"],
      },
      {
        label: "Deployment Head Room",
        value: memory ? `${Math.round(roomPct)}%` : "—",
        tone: "blue" as const,
        lines: [memory ? `${fmtGB(memory.availableMb)} AVAILABLE` : "MEMORY SNAPSHOT N/A", memory ? `OF ${fmtGB(memory.totalMb)} TOTAL` : ""],
      },
      {
        label: "Active Node Count",
        value: `${onlineNodes} / ${totalNodes}`,
        tone: "blue" as const,
        lines: [
          downNodes === 0 && heldNodes === 0 ? "ALL ONLINE" : `${heldNodes} HELD · ${downNodes} DOWN`,
          "APP · DEV · CHAT · SCHED",
        ],
      },
    ];
  }, [app, dev, chat, scheduler, devHold, auxHolds, liveStats, memory, roomPct, onlineNodes, totalNodes, heldNodes, downNodes]);

  /* ------------------------------------------------ terminal result banner */

  const terminalBanner = useMemo(() => {
    if (!job || jobActive) return null;
    if (job.acknowledgedAt) return null;
    if (job.status === "succeeded") {
      return (
        <HudPanel label="Update succeeded" actions={job.safeMode ? <HudBadge tone="amber">safe-mode drill</HudBadge> : null}>
          <div className="space-y-3">
            <p className={`${F_HUD} flex flex-wrap items-center gap-2 text-[12.5px] text-[#a9f2c1]`}>
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />
              Deployed <span className="font-mono text-[#eaf7ff]">{job.installedSha?.slice(0, 7) ?? job.targetShortSha}</span> (was{" "}
              <span className="font-mono">{job.previousSha?.slice(0, 7) ?? "—"}</span>) in {fmtDuration(job.durationMs)} — completed{" "}
              {job.completedAt ? fmtDT(job.completedAt) : "—"}.
            </p>
            <div className="grid gap-2 text-[11px] sm:grid-cols-3">
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Installed commit</p>
                <p className="mt-0.5 font-mono text-[#8fdcff]">{job.installedSha?.slice(0, 7) ?? job.targetShortSha}</p>
              </div>
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Previous commit</p>
                <p className="mt-0.5 font-mono text-[#8fdcff]">{job.previousSha?.slice(0, 7) ?? "—"}</p>
              </div>
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Commits installed</p>
                <p className="mt-0.5 text-[#eaf7ff]">{job.commits.length}</p>
              </div>
            </div>
            {services ? (
              <p className={`${F_HUD} text-[10.5px] text-[#7a99ad]`}>
                Current services: app {appHealthy ? "healthy" : "unhealthy"} · chat {chat?.healthy ? "healthy" : "unhealthy"} ·
                scheduler {scheduler?.healthy ? "healthy" : "unhealthy"}
              </p>
            ) : null}
            {canDeploy ? (
              <HudButton variant="primary" onClick={() => void acknowledge()}>
                Acknowledge
              </HudButton>
            ) : (
              <p className={`${F_HUD} text-[10.5px] text-[#7a99ad]`}>An administrator (superadmin/ops) can acknowledge this result.</p>
            )}
          </div>
        </HudPanel>
      );
    }
    const rolledBack = job.status === "failed_rolled_back";
    const rollbackFailed = job.status === "rollback_failed";
    if (rolledBack || rollbackFailed || job.status === "failed") {
      return (
        <HudPanel label={rollbackFailed ? "Update failed — rollback FAILED (manual intervention required)" : rolledBack ? "Update failed — previous version restored" : "Update failed — live application untouched"}>
          <div className="space-y-3">
            <p className={`${F_HUD} text-[12px] ${rollbackFailed ? "text-[#ffadad]" : "text-[#ffd28a]"}`}>
              {job.failureReason ?? "The deployment did not complete."}
            </p>
            <div className="grid gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-4">
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Failed stage</p>
                <p className="mt-0.5 capitalize text-[#eaf7ff]">{job.failureStage?.replace(/_/g, " ") ?? "—"}</p>
              </div>
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Target commit</p>
                <p className="mt-0.5 font-mono text-[#8fdcff]">{job.targetShortSha}</p>
              </div>
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Previous commit</p>
                <p className="mt-0.5 font-mono text-[#8fdcff]">{job.previousSha?.slice(0, 7) ?? "—"}</p>
              </div>
              <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                <p className="text-[#7a99ad]">Rollback</p>
                <p className="mt-0.5 capitalize text-[#eaf7ff]">
                  {job.rollback.status}
                  {job.rollback.completedAt ? ` · ${fmtDT(job.rollback.completedAt)}` : ""}
                </p>
              </div>
            </div>
            {rollbackFailed ? (
              <HudNote tone="red" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />}>
                Automatic rollback did NOT verify healthy. Last recovery step: {job.rollback.lastStep ?? "—"}. Do not assume the
                previous version is serving — check the service board (Infrastructure) and the deployment log, then follow the manual
                recovery procedure in the documentation.
              </HudNote>
            ) : rolledBack ? (
              <HudNote tone="green" icon={<ShieldCheck className="h-3 w-3 shrink-0" aria-hidden />}>
                Restored to {job.rollback.restoredSha?.slice(0, 7) ?? job.previousSha?.slice(0, 7) ?? "—"} and verified healthy at{" "}
                {job.rollback.completedAt ? fmtDT(job.rollback.completedAt) : "—"}.
              </HudNote>
            ) : (
              <p className={`${F_HUD} text-[10.5px] text-[#7a99ad]`}>
                The failure happened before activation — the live application was never switched and services were not restarted.
              </p>
            )}
            {canDeploy ? (
              <HudButton onClick={() => void acknowledge()}>Acknowledge</HudButton>
            ) : (
              <p className={`${F_HUD} text-[10.5px] text-[#7a99ad]`}>An administrator (superadmin/ops) can acknowledge this result.</p>
            )}
          </div>
        </HudPanel>
      );
    }
    return null;
  }, [job, jobActive, services, canDeploy, acknowledge, appHealthy, chat, scheduler]);

  /* -------------------------------------------------------------- render */

  const statusStrip = (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-y border-[#1a3350]/80 bg-[#0b1f33]/70 px-4 py-2 sm:px-6">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <HudKV k="Running" v={check?.runningShortSha ?? "unknown"} tone="text-[#8fdcff]" />
        <HudKV k="Branch" v={check?.repo.branch ?? "—"} />
        <HudKV k="Checked" v={check ? relativeAge(check.lastCheckAt, now) : "—"} />
        <HudKV
          k="Pipeline"
          v={check?.safeMode === false ? "LIVE" : check ? "DRILL" : "—"}
          tone={check?.safeMode === false ? "text-[#ffadad]" : "text-[#ffd28a]"}
        />
        {services ? (
          <HudBadge tone={services.productionHealthy ? "green" : services.productionPaused && appHealthy ? "amber" : "red"}>
            {services.productionHealthy
              ? "production healthy"
              : services.productionPaused && appHealthy
                ? "production paused for update"
                : "production attention needed"}
          </HudBadge>
        ) : null}
      </div>
      <div className="flex items-center gap-3">
        <span className={`${F_HUD} text-[10px] tracking-[0.1em] text-[#5c7d94]`}>
          LAST PROBE {relativeAge(services?.checkedAt ?? null, now)}
        </span>
        <HudButton size="sm" onClick={() => { void fetchServices(); void fetchLive(); }} disabled={servicesLoading}>
          <RefreshCw className={servicesLoading ? "h-3 w-3 animate-spin" : "h-3 w-3"} aria-hidden />
          Refresh
        </HudButton>
      </div>
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="System Update Center"
        description="Monitor system health, review application updates and manage deployments — the HUD console below is the live operations view."
      />

      <HudConsole>
        <HudHeader
          banner="SYSTEM HEALTH STATUS"
          active={tab}
          onTabChange={(id) => handleTab(id as HudTabId)}
          tabs={[
            { id: "overview", label: "OVERVIEW" },
            { id: "infrastructure", label: "INFRASTRUCTURE" },
            { id: "deployments", label: "DEPLOYMENTS", alert: jobActive },
            { id: "metrics", label: "METRICS ANALYSIS" },
          ]}
        />

        {statusStrip}

        {/* Reconnect strip — active job + failing polls (restart window).
            Inside the console so it stays visible on every view. */}
        {jobActive && reconnectErrCount > 0 ? (
          <div className="mx-3 mt-3 flex flex-wrap items-center gap-2 border border-[#f5a623]/45 bg-[#241a09]/70 px-3.5 py-2.5 sm:mx-4">
            <Loader2 className="h-4 w-4 animate-spin text-[#f5a623]" aria-hidden />
            <p className={`${F_HUD} text-[11.5px] font-semibold uppercase tracking-[0.12em] text-[#ffd28a]`}>
              System restarting — waiting for services to reconnect… (retrying every {Math.min(2 * 2 ** (reconnectErrCount - 1), 15)}s)
            </p>
          </div>
        ) : null}

        <div className="p-3 sm:p-4">
          {/* ---------------------------------------------------- OVERVIEW */}
          {tab === "overview" ? (
            <div className="space-y-3">
              {/* live/terminal deployment pointer strip */}
              {jobActive || (job && !job.acknowledgedAt) ? (
                <div className="flex flex-wrap items-center justify-between gap-3 border border-[#3fc6f0]/40 bg-[#0c2338]/70 px-3.5 py-2.5">
                  <p className={`${F_HUD} flex items-center gap-2 text-[11.5px] font-semibold uppercase tracking-[0.12em] text-[#a8e2fa]`}>
                    <Rocket className="h-3.5 w-3.5" aria-hidden />
                    {jobActive ? `Deployment in progress — ${job?.targetShortSha}` : `Deployment result ready — ${job?.status?.replace(/_/g, " ")}`}
                  </p>
                  <HudButton size="sm" onClick={() => handleTab("deployments")}>
                    View deployment →
                  </HudButton>
                </div>
              ) : null}

              {/* KPI row — 6 live cards */}
              {servicesError && !services ? (
                <HudError message={servicesError} onRetry={() => void fetchServices()} />
              ) : !services ? (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
                  {Array.from({ length: 6 }, (_, i) => (
                    <div key={i} className="h-[104px] animate-pulse border border-[#1b4a66]/50 bg-[#123049]/50" />
                  ))}
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-6">
                  {kpiCards.map((c) => (
                    <HudCard key={c.label} label={c.label} value={c.value} tone={c.tone as "green"} lines={c.lines} />
                  ))}
                </div>
              )}

              {/* middle band: updates status + gauges | deployment history */}
              <div className="grid gap-3 lg:grid-cols-[1.15fr_1fr]">
                <HudPanel
                  label="Application Updates Status"
                  actions={
                    <>
                      <HudButton size="sm" onClick={() => void runCheck()} disabled={checking}>
                        <RefreshCw className={checking ? "h-3 w-3 animate-spin" : "h-3 w-3"} aria-hidden />
                        {checking ? "Checking…" : "Check"}
                      </HudButton>
                      {check?.updateAvailable && canDeploy && !jobActive ? (
                        <HudButton size="sm" variant="primary" onClick={() => setConfirmOpen(true)} disabled={!reviewedSha}>
                          <Rocket className="h-3 w-3" aria-hidden /> Deploy {check.latestShortSha}
                        </HudButton>
                      ) : null}
                    </>
                  }
                >
                  <div className="space-y-3">
                    {checkError && !check ? (
                      <HudError message={checkError} onRetry={() => void runCheck()} />
                    ) : !check ? (
                      <div className="h-16 animate-pulse border border-[#1b4a66]/50 bg-[#123049]/50" />
                    ) : check.degraded ? (
                      <HudNote tone="amber" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />} title="Update check unavailable">
                        <p>{check.degradedReason ?? "GitHub comparison failed."} No update will be offered while the check cannot complete reliably.</p>
                      </HudNote>
                    ) : !check.updateAvailable ? (
                      <HudNote tone="green" icon={<ShieldCheck className="h-3 w-3 shrink-0" aria-hidden />} title="You are up to date">
                        <p>
                          Production is running <span className="font-mono text-[#a9f2c1]">{check.runningShortSha}</span> — the latest
                          commit on {check.repo.branch}
                          {check.commitsBehind > 0
                            ? ` (note: the branch is ${check.commitsBehind} commit(s) BEHIND the running build — history rewrite? investigate before deploying)`
                            : ""}
                          .
                        </p>
                      </HudNote>
                    ) : (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                        <HudKV k="Installed" v={check.runningShortSha ?? "unknown"} tone="text-[#8fdcff]" />
                        <HudKV k="Latest" v={check.latestShortSha} tone="text-[#a9f2c1]" />
                        <HudKV k="Ahead" v={`${pendingCount} commit${pendingCount === 1 ? "" : "s"}`} tone="text-[#ffd28a]" />
                      </div>
                    )}
                    <HudChart
                      series={chartSeries}
                      xLabels={chartLabels}
                      unit="ms"
                      collectHint="Collecting live samples — the curve fills in as the 15 s probe cadence accumulates history."
                    />
                    <div className="flex flex-col gap-2.5 border-t border-[#1a3350]/70 pt-3 sm:flex-row sm:items-center sm:justify-around">
                      <HudGauge label="MEM" value={memPct} color={HUD.teal} />
                      <HudGauge label="NODES" value={nodesPct} color="#5fe08a" />
                      <HudGauge label="ROOM" value={roomPct} color={HUD.orange} />
                    </div>
                  </div>
                </HudPanel>

                <HudPanel label="Deployment History" bodyClassName="p-3.5">
                  {history && history.entries.length > 0 ? (
                    <HistoryTable entries={history.entries} maxRows={8} />
                  ) : (
                    <div className="flex h-full min-h-[180px] items-center justify-center border border-dashed border-[#2a6488]/60 bg-[#0c1f33]/40 px-3.5 py-8 text-center">
                      <div>
                        <p className={`${F_HUD} text-[11.5px] text-[#8fb0c5]`}>
                          No deployments recorded yet — the first deploy will be listed here.
                        </p>
                        <p className={`${F_HUD} mt-1 text-[10px] tracking-[0.1em] text-[#5c7d94]`}>
                          ENVIRONMENT · COMMIT / REVISION · STATUS / TIMESTAMP
                        </p>
                      </div>
                    </div>
                  )}
                </HudPanel>
              </div>

              {/* commit changed list */}
              <HudPanel
                label="Commit Changed List"
                actions={
                  check?.updateAvailable ? (
                    <span className={`${F_HUD} text-[10px] tracking-[0.12em] text-[#7a99ad]`}>
                      {check.commits.length} PENDING · NEWEST FIRST
                    </span>
                  ) : null
                }
              >
                {check?.updateAvailable && check.commits.length > 0 ? (
                  <div className="grid gap-2.5 sm:grid-cols-3">
                    {check.commits.slice(0, 3).map((c) => (
                      <CommitCard key={c.sha} commit={c} />
                    ))}
                  </div>
                ) : (
                  <div className="border border-dashed border-[#2a6488]/60 bg-[#0c1f33]/40 px-3.5 py-5 text-center">
                    <p className={`${F_HUD} text-[11.5px] text-[#8fb0c5]`}>
                      {check?.degraded
                        ? "Pending changes are unavailable while the update check is degraded."
                        : `No pending changes — production (${check?.runningShortSha ?? "—"}) is the newest commit on ${check?.repo.branch ?? "main"}.`}
                    </p>
                    <p className={`${F_HUD} mt-1 text-[10px] tracking-[0.1em] text-[#5c7d94]`}>
                      {check?.updateAvailable ? "FULL CHANGELOG: DEPLOYMENTS VIEW" : "NEW COMMITS APPEAR HERE AFTER A CHECK"}
                    </p>
                  </div>
                )}
              </HudPanel>
            </div>
          ) : null}

          {/* ---------------------------------------------- INFRASTRUCTURE */}
          {tab === "infrastructure" ? (
            <div className="space-y-3">
              {servicesError && !services ? (
                <HudError message={servicesError} onRetry={() => void fetchServices()} />
              ) : !services ? (
                <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
                  {Array.from({ length: 4 }, (_, i) => (
                    <div key={i} className="h-40 animate-pulse border border-[#1b4a66]/50 bg-[#123049]/50" />
                  ))}
                </div>
              ) : (
                <>
                  <HudPanel label="Service Board — Application-Level Probes" actions={<HudBadge tone="dim">auto-refresh 15 s</HudBadge>} bodyClassName="p-3">
                    <div className="grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
                      {services.services.map((svc) => (
                        <HudServiceTile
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
                  </HudPanel>

                  {/* Headroom strip — live pausable-service inventory + the
                      master pause/resume controls (dev + chat + scheduler;
                      the app on :3000 is never pausable: it is the product). */}
                  <HudPanel
                    label="Deployment Headroom"
                    actions={
                      canDeploy ? (
                        <div className="flex flex-wrap gap-2">
                          {anyPausableRunning ? (
                            <HudButton size="sm" onClick={() => setPauseTarget("all")}>
                              <PauseCircle className="h-3 w-3" aria-hidden /> Pause all pausable
                            </HudButton>
                          ) : null}
                          {anyHeld ? (
                            <HudButton size="sm" onClick={() => setResumeTarget("all")} disabled={resumingId === "all"}>
                              {resumingId === "all" ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Play className="h-3 w-3" aria-hidden />}
                              Resume all paused
                            </HudButton>
                          ) : null}
                        </div>
                      ) : null
                    }
                  >
                    <div className="space-y-3">
                      {memory ? (
                        <div>
                          {/* free-memory bar with the ~2.6 GB build-peak marker */}
                          <div className="relative h-3.5 border border-[#1b4a66] bg-[#0b1d2f]">
                            <div
                              className="absolute inset-y-0 left-0 bg-[linear-gradient(90deg,#1d7ab0,#3fc6f0)]"
                              style={{ width: `${Math.min(100, roomPct)}%` }}
                            />
                            {[25, 50, 75].map((p) => (
                              <span key={p} aria-hidden className="absolute inset-y-0 w-px bg-[#0a1b2e]/80" style={{ left: `${p}%` }} />
                            ))}
                            <span
                              aria-hidden
                              className="absolute -inset-y-1 w-0.5 bg-[#f5a623] shadow-[0_0_8px_rgba(245,166,35,0.8)]"
                              style={{ left: `${Math.min(100, (2600 / memory.totalMb) * 100)}%` }}
                              title="Release-build peak (~2.6 GB)"
                            />
                          </div>
                          <div className={`${F_HUD} mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10px] tracking-[0.08em] text-[#7a99ad]`}>
                            <span>
                              <span className="font-semibold text-[#8fdcff]">{fmtGB(memory.availableMb)} FREE</span> OF{" "}
                              {fmtGB(memory.totalMb)}
                            </span>
                            <span className="flex items-center gap-1.5">
                              <span aria-hidden className="inline-block h-2.5 w-0.5 bg-[#f5a623]" /> BUILD PEAK ≈2.6 GB
                            </span>
                          </div>
                        </div>
                      ) : null}
                      <p className={`${F_HUD} text-[11px] leading-relaxed text-[#8fb0c5]`}>
                        {memory ? <>Release builds need ~2.6 GB at peak. </> : null}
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
                  </HudPanel>
                </>
              )}
            </div>
          ) : null}

          {/* ------------------------------------------------ DEPLOYMENTS */}
          {tab === "deployments" ? (
            <div className="space-y-3">
              {/* E. Live deployment progress (active job). */}
              {jobActive && job ? (
                <HudPanel
                  label="Deployment in progress"
                  actions={
                    <>
                      <HudBadge tone="cyan">{job.status.replace(/_/g, " ")}</HudBadge>
                      {job.safeMode ? <HudBadge tone="amber">safe-mode drill</HudBadge> : null}
                    </>
                  }
                >
                  <div className="space-y-3">
                    <p className={`${F_HUD} text-[11.5px] text-[#8fb0c5]`}>
                      Installing approved commit <span className="font-mono text-[#8fdcff]">{job.targetShortSha}</span> — started{" "}
                      {job.startedAt ? fmtDT(job.startedAt) : "—"}. Production services may briefly become unavailable while they
                      restart.
                    </p>
                    <div className="grid gap-4 lg:grid-cols-2">
                      <StageList stages={job.stages} />
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <p className={`${F_HUD} flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] text-[#9fc3d8]`}>
                            <Terminal className="h-3.5 w-3.5" aria-hidden /> Deployment log
                          </p>
                          <HudButton
                            size="sm"
                            variant="ghost"
                            disabled={!job.logTail?.length}
                            onClick={() => void copyToClipboard(job.logTail.join("\n"), "Deployment log")}
                          >
                            <Copy className="h-3 w-3" aria-hidden /> Copy log
                          </HudButton>
                        </div>
                        <pre
                          ref={logRef}
                          className="max-h-72 overflow-y-auto whitespace-pre-wrap break-all rounded-[3px] border border-[#123a54] bg-[#04101c] p-3 font-mono text-[11px] leading-relaxed text-[#bfe7fa] [scrollbar-width:thin] [scrollbar-color:rgba(63,198,240,0.4)_transparent]"
                          aria-label="Live deployment log tail"
                        >
                          {job.logTail?.length ? job.logTail.join("\n") : "Waiting for runner output…"}
                        </pre>
                      </div>
                    </div>
                  </div>
                </HudPanel>
              ) : null}

              {/* F/G. Terminal result banner (until acknowledged). */}
              {terminalBanner}

              {/* C. Update review. */}
              <HudPanel
                label="Application Updates"
                actions={
                  <HudButton size="sm" onClick={() => void runCheck()} disabled={checking}>
                    <RefreshCw className={checking ? "h-3 w-3 animate-spin" : "h-3 w-3"} aria-hidden />
                    {checking ? "Checking…" : "Check for updates"}
                  </HudButton>
                }
              >
                {checkError && !check ? (
                  <HudError message={checkError} onRetry={() => void runCheck()} />
                ) : !check ? (
                  <div className="h-16 animate-pulse border border-[#1b4a66]/50 bg-[#123049]/50" />
                ) : check.degraded ? (
                  <HudNote tone="amber" icon={<AlertTriangle className="h-3 w-3 shrink-0" aria-hidden />} title="Update check unavailable">
                    <p>
                      Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked{" "}
                      {relativeAge(check.lastCheckAt, now)} — {check.degradedReason ?? "GitHub comparison failed."} No update will be
                      offered while the check cannot complete reliably.
                    </p>
                  </HudNote>
                ) : !check.updateAvailable ? (
                  <HudNote tone="green" icon={<ShieldCheck className="h-3 w-3 shrink-0" aria-hidden />} title="You are up to date">
                    <p>
                      Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked{" "}
                      {relativeAge(check.lastCheckAt, now)}. Production is running{" "}
                      <span className="font-mono text-[#a9f2c1]">{check.runningShortSha}</span> — the latest commit on{" "}
                      {check.repo.branch}
                      {check.commitsBehind > 0
                        ? ` (the branch is ${check.commitsBehind} commit(s) BEHIND the running build — history rewrite? investigate before deploying)`
                        : ""}
                      .
                    </p>
                  </HudNote>
                ) : (
                  <div className="space-y-3">
                    <div className="grid gap-2 text-[11px] sm:grid-cols-2 lg:grid-cols-4">
                      <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                        <p className="text-[#7a99ad]">Installed version</p>
                        <p className="mt-0.5 font-mono text-[#8fdcff]">{check.runningShortSha ?? "unknown"}</p>
                      </div>
                      <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                        <p className="text-[#7a99ad]">Latest available</p>
                        <p className="mt-0.5 font-mono text-[#8fdcff]">{check.latestShortSha}</p>
                      </div>
                      <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                        <p className="text-[#7a99ad]">Commits ahead</p>
                        <p className="mt-0.5 font-semibold text-[#a9f2c1]">{pendingCount}</p>
                      </div>
                      <div className="border border-[#1b4a66]/70 bg-[#0c1f33]/60 p-2.5">
                        <p className="text-[#7a99ad]">Branch</p>
                        <p className="mt-0.5 font-mono text-[#8fdcff]">{check.repo.branch}</p>
                      </div>
                    </div>
                    <div>
                      <p className={`${F_HUD} mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.16em] text-[#9fc3d8]`}>
                        <Package className="h-3.5 w-3.5" aria-hidden /> Pending changes ({check.commits.length} shown, newest first)
                      </p>
                      <div className="max-h-96 space-y-2 overflow-y-auto pr-1 [scrollbar-width:thin] [scrollbar-color:rgba(63,198,240,0.4)_transparent]">
                        {check.commits.map((c) => (
                          <CommitRow key={c.sha} commit={c} />
                        ))}
                      </div>
                    </div>
                    {canDeploy ? (
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center gap-3">
                          <HudButton variant="primary" onClick={() => setConfirmOpen(true)} disabled={jobActive || !reviewedSha}>
                            <Rocket className="h-3.5 w-3.5" aria-hidden /> Deploy Update &amp; Restart Services
                          </HudButton>
                          <p className={`${F_HUD} text-[10.5px] text-[#7a99ad]`}>
                            Deploys exactly <span className="font-mono text-[#8fdcff]">{reviewedSha?.slice(0, 7)}</span> — the version
                            you reviewed above.
                          </p>
                        </div>
                        {memoryHint}
                      </div>
                    ) : (
                      <HudNote tone="cyan" icon={<ShieldAlert className="h-3 w-3 shrink-0" aria-hidden />}>
                        Reviewing updates is available to all administrators. Deploying requires the{" "}
                        <span className="font-mono">system.update</span> capability (superadmin / operations).
                      </HudNote>
                    )}
                  </div>
                )}
              </HudPanel>

              {/* Deployment history (full). */}
              <HudPanel
                label="Deployment History"
                bodyClassName="p-0"
                actions={history?.entries.length ? <HudBadge tone="dim">{history.entries.length} recorded</HudBadge> : null}
              >
                {history && history.entries.length > 0 ? (
                  <HistoryTable entries={history.entries} />
                ) : (
                  <p className={`${F_HUD} px-3.5 py-6 text-center text-[11px] text-[#7a99ad]`}>No deployments recorded yet.</p>
                )}
              </HudPanel>
            </div>
          ) : null}

          {/* -------------------------------------------- METRICS ANALYSIS */}
          {tab === "metrics" ? (
            <div className="space-y-3">
              <HudPanel
                label="Service Response · Live"
                actions={<HudBadge tone="dim">15 s probe cadence · last {latency.length} samples</HudBadge>}
              >
                <HudChart
                  series={chartSeries}
                  xLabels={chartLabels}
                  unit="ms"
                  height={240}
                  collectHint="Collecting live samples — each service's probe latency lands here every 15 seconds (gaps = offline)."
                />
              </HudPanel>

              <div className="grid gap-3 lg:grid-cols-[1fr_1.2fr]">
                <HudPanel label="Capacity Gauges">
                  <div className="flex flex-col gap-4 py-1">
                    <HudGauge label="MEM" value={memPct} color={HUD.teal} />
                    <HudGauge label="NODES" value={nodesPct} color="#5fe08a" />
                    <HudGauge label="ROOM" value={roomPct} color={HUD.orange} />
                    <p className={`${F_HUD} border-t border-[#1a3350]/70 pt-3 text-[10.5px] leading-relaxed text-[#7a99ad]`}>
                      MEM = resident share of total memory · NODES = services online · ROOM = memory available for the release build
                      (peak ≈2.6 GB).
                    </p>
                  </div>
                </HudPanel>

                <HudPanel label="Probe Details">
                  {services ? (
                    <div className="space-y-2.5">
                      {services.services.map((svc) => (
                        <div key={svc.id} className="border-b border-[#1a3350]/60 pb-2.5 last:border-0 last:pb-0">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className={`${F_HUD} flex items-center gap-2 text-[12px] font-semibold text-[#eaf7ff]`}>
                              <HudDot tone={dotTone(svc.status)} /> {svc.name}
                            </p>
                            <span className={`${F_HUD} text-[10px] tracking-[0.1em] text-[#7a99ad]`}>
                              :{svc.port} · {svc.latencyMs != null ? `${svc.latencyMs} MS` : "NO ANSWER"} ·{" "}
                              {svc.checkedAt ? fmtDT(svc.checkedAt) : "—"}
                            </span>
                          </div>
                          <p className={`${F_HUD} mt-1 text-[10.5px] leading-snug text-[#8fb0c5]`}>{svc.detail}</p>
                        </div>
                      ))}
                      {liveStats ? (
                        <div className="flex flex-wrap gap-x-4 gap-y-1.5 border-t border-[#1a3350]/70 pt-2.5">
                          <HudKV k="App RSS" v={`${Math.round(liveStats.rssMb)} MB`} />
                          <HudKV k="Heap" v={`${Math.round(liveStats.heapUsedMb)} MB`} />
                          <HudKV k="ELag p95" v={`${liveStats.eventLoopLagP95Ms?.toFixed?.(1) ?? "—"} MS`} />
                          <HudKV k="Uptime" v={fmtUp(liveStats.uptimeSec)} />
                        </div>
                      ) : null}
                    </div>
                  ) : (
                    <div className="h-32 animate-pulse border border-[#1b4a66]/50 bg-[#123049]/50" />
                  )}
                </HudPanel>
              </div>

              {memory ? (
                <HudPanel label="Memory Headroom" actions={<GaugeIcon className="h-3.5 w-3.5 text-[#7a99ad]" aria-hidden />}>
                  <div className="relative h-4 border border-[#1b4a66] bg-[#0b1d2f]">
                    <div className="absolute inset-y-0 left-0 bg-[linear-gradient(90deg,#1d7ab0,#3fc6f0)]" style={{ width: `${Math.min(100, roomPct)}%` }} />
                    <span
                      aria-hidden
                      className="absolute -inset-y-1 w-0.5 bg-[#f5a623] shadow-[0_0_8px_rgba(245,166,35,0.8)]"
                      style={{ left: `${Math.min(100, (2600 / memory.totalMb) * 100)}%` }}
                      title="Release-build peak (~2.6 GB)"
                    />
                  </div>
                  <div className={`${F_HUD} mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[10.5px] tracking-[0.08em] text-[#7a99ad]`}>
                    <span>
                      <span className="font-semibold text-[#8fdcff]">{fmtGB(memory.availableMb)} FREE</span> · {fmtGB(memory.totalMb - memory.availableMb)} USED ·{" "}
                      {fmtGB(memory.totalMb)} TOTAL
                    </span>
                    <span className="flex items-center gap-1.5">
                      <span aria-hidden className="inline-block h-3 w-0.5 bg-[#f5a623]" /> BUILD PEAK ≈2.6 GB
                      {memory.availableMb < 2600 ? <span className="font-semibold text-[#ffd28a]"> — BELOW PEAK, PAUSE SERVICES BEFORE DEPLOYING</span> : null}
                    </span>
                  </div>
                </HudPanel>
              ) : null}
            </div>
          ) : null}
        </div>
      </HudConsole>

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
          If health checks fail after the switch, the previous release is restored automatically and re-verified — you will see the
          result either way.
        </p>
        {check?.safeMode ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            SAFE-MODE DRILL: the release is built for real, but activation and service restarts are simulated — the currently running
            services are not touched.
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
