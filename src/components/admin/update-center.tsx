"use client";
// ============================================================================
// UpdateCenterView — the Admin "System Update Center", rendered as a premium
// NOMOFEE SaaS dashboard (design reference: "NOMOFEE System Health
// Dashboard", 2026-12-11 revamp).
//
// VISUAL LANGUAGE
//   Clean white cards (rounded-[20px], thin #DCEAF3 borders, soft shadows) on
//   a very light blue-aqua gradient canvas with soft decorative blobs; mint /
//   cyan gradients reserved for highlighted status panels; dark navy
//   typography; green = healthy, red = failed/offline, blue = informational.
//
// LAYOUT (single page, no tabs — reference layout):
//   Header (logo + title + Live/Last-updated/Refresh)
//   System summary bar (uptime · branch · last checked · pipeline · prod pill)
//   Services Overview (2×2) | Deployment Headroom (donut + bar + PAUSE ALL)
//   Application Updates  | Deployment History (row-span-2, table + detail)
//   Deployment Status    |
//   Deployment Log — Admin MFA Required (server-enforced unlock, §9)
//
// BEHAVIOUR CONTRACTS preserved verbatim from the previous implementation:
//   • Service probes are application-level (not just port availability);
//     a DOWN dev server reads as red OFFLINE, a held chat/scheduler reads as
//     amber PAUSED with the auto-resume promise.
//   • Reconnection: polls /api/admin/updates/status at 2 s while a job is
//     active; on error the interval doubles (max 15 s) and the "System
//     restarting" banner shows WITHOUT treating the failure as an auth
//     error. The active job id persists in localStorage.
//   • RBAC: moderator = read-only; deploy/pause/resume/acknowledge require
//     the system.update capability (enforced SERVER-side; the UI mirrors
//     lib/admin-caps.ts so it never offers what the API would reject).
//   • PRODUCTION SAFETY: the Production App Server (:3000) has NO toggle, is
//     never included in pause operations (the backend only pauses dev/chat/
//     scheduler), and its tile is explicitly read-only.
//   • The Deployment Log is locked behind MFA — enforced by the SERVER
//     (/api/admin/updates/logs returns 403 MFA_REQUIRED without a live
//     unlock grant; the UI lock is presentation only).
// ============================================================================
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  Activity,
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  History as HistoryIcon,
  Layers,
  Leaf,
  Lightbulb,
  Loader2,
  LockKeyhole,
  LockOpen,
  MessageSquare,
  MinusCircle,
  Package,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  Search,
  Server,
  ServerCog,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Undo2,
  XCircle,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { apiGet, apiSend, ApiError } from "./use-api";
import { useApp } from "@/lib/app-store";
import { roleHasCap } from "@/lib/admin-caps";
import { cn } from "@/lib/utils";
import { ConfirmDialog, fmtDT } from "./ui-bits";
import { GithubConnectionTab } from "./github-connection";
import type {
  DevServerHoldStatus,
  PausableServiceSnapshot,
  ServiceHoldStatus,
  UpdateCheckData,
  UpdateCommitInfo,
  UpdateHistoryData,
  UpdateHistoryEntry,
  UpdateJobState,
  UpdateLogsData,
  UpdateLogsUnlockData,
  UpdateModeData,
  UpdateServiceStatus,
  UpdateServicesData,
  UpdateStageState,
} from "@/lib/types/api-contract";

const JOB_LS_KEY = "nmf-uc-active-job";

/* ------------------------------------------------------------- formatters */

function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** "857d 15h" style uptime for the summary bar. */
function fmtUptime(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec)) return "—";
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(sec % 60)}s`;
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

function fmtGB(mb: number): string {
  return `${(mb / 1024).toFixed(1)} GB`;
}

/** MB-aware formatter (stays in MB below 1 GB). */
function fmtMB(mb: number): string {
  return mb >= 1024 ? fmtGB(mb) : `${Math.max(1, Math.round(mb))} MB`;
}

/** Non-breaking join — keeps compound meta tokens ("~71 MB RSS", "Lag 2.0 ms")
 *  on one line inside narrow service tiles. */
function nb(...parts: (string | number | null | undefined)[]): string {
  return parts.filter((p) => p != null && p !== "").join("\u00A0");
}

function fmtCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/* ------------------------------------------------------------- brand bits */

/** NOMOFEE logomark — abstract rounded "n" arcs with two dots (teal→green). */
function NomofeeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 44 44" className={className} aria-hidden focusable="false">
      <defs>
        <linearGradient id="nmf-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#14B8A6" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <path
        d="M11 34V19a11 11 0 0 1 22 0v15"
        fill="none"
        stroke="url(#nmf-logo-g)"
        strokeWidth="6.5"
        strokeLinecap="round"
      />
      <circle cx="17" cy="39.5" r="2.1" fill="#14B8A6" />
      <circle cx="24" cy="39.5" r="2.1" fill="#84CC16" />
    </svg>
  );
}

/** Endless scrolling waveform (Deployment Status decoration). Uses the
 *  `.nmf-wave` keyframes injected once in UpdateCenterView. */
function WaveLine({ className }: { className?: string }) {
  const wave =
    "M0 20 Q 12.5 4, 25 20 T 50 20 T 75 20 T 100 20 T 125 20 T 150 20 T 175 20 T 200 20 T 225 20 T 250 20 T 275 20 T 300 20";
  return (
    <div className={cn("relative overflow-hidden", className)} aria-hidden>
      <div className="nmf-wave flex w-max items-center">
        {[0, 1].map((i) => (
          <svg key={i} width="300" height="40" viewBox="0 0 300 40" className="shrink-0" focusable="false">
            <defs>
              <linearGradient id="nmf-wave-g" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0%" stopColor="#5EEAD4" />
                <stop offset="100%" stopColor="#0891B2" />
              </linearGradient>
            </defs>
            <path d={wave} fill="none" stroke="url(#nmf-wave-g)" strokeWidth="2.5" strokeLinecap="round" opacity="0.9" />
          </svg>
        ))}
      </div>
    </div>
  );
}

/* --------------------------------------------------------- status mapping */

const SERVICE_STATUS_LABEL: Record<UpdateServiceStatus["status"], string> = {
  online: "Online",
  held: "Paused",
  degraded: "Degraded",
  offline: "Offline",
  expected_offline: "Offline",
  unknown: "Unknown",
};

/** The prominent response-time slot on a service tile. */
function tileValue(svc: UpdateServiceStatus | null, held: boolean): { text: string; cls: string } {
  if (!svc) return { text: "—", cls: "text-slate-400" };
  if (svc.status === "online") {
    return svc.latencyMs != null
      ? { text: `${svc.latencyMs} MS`, cls: "text-[#10B981]" }
      : { text: "ONLINE", cls: "text-[#10B981]" };
  }
  if (held || svc.status === "held") return { text: "PAUSED", cls: "text-[#F59E0B]" };
  if (svc.status === "degraded") return { text: "DEGRADED", cls: "text-[#F59E0B]" };
  if (svc.status === "offline" || svc.status === "expected_offline") return { text: "OFFLINE", cls: "text-[#EF4444]" };
  return { text: "UNKNOWN", cls: "text-slate-400" };
}

function historyStatus(status: string): { tone: "green" | "amber" | "red" | "blue" | "slate"; label: string } {
  if (status === "succeeded") return { tone: "green", label: "SUCCESS" };
  if (status === "failed_rolled_back") return { tone: "amber", label: "ROLLED BACK" };
  if (status === "rollback_failed") return { tone: "red", label: "ROLLBACK FAILED" };
  if (status === "failed") return { tone: "red", label: "FAILED" };
  if (status === "running" || status === "preparing" || status === "verifying") return { tone: "blue", label: "IN PROGRESS" };
  if (status === "cancelled") return { tone: "slate", label: "CANCELLED" };
  return { tone: "slate", label: status.replace(/_/g, " ").toUpperCase() };
}

/* ------------------------------------------------------------- primitives */

const CARD =
  "rounded-[20px] border border-[#DCEAF3] bg-white shadow-[0_4px_18px_rgba(25,60,120,0.06)]";
const SCROLL =
  "[scrollbar-width:thin] [scrollbar-color:rgba(20,120,140,0.35)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#48D9D0]/50";

/** White section card with the reference header row (icon + title + actions). */
function SectionCard({
  icon: Icon,
  iconCls,
  title,
  actions,
  children,
  className,
  bodyClassName,
  id,
}: {
  icon: typeof Server;
  iconCls?: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  id?: string;
}) {
  return (
    <section id={id} className={cn(CARD, "flex flex-col p-4 sm:p-5", className)}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <Icon className={cn("h-[22px] w-[22px] shrink-0", iconCls ?? "text-[#00C4B4]")} aria-hidden />
          <h2 className="truncate text-[17px] font-extrabold tracking-tight text-[#10234F]">{title}</h2>
        </div>
        {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
      </div>
      <div className={cn("mt-4 flex-1", bodyClassName)}>{children}</div>
    </section>
  );
}

/** Compact ON/OFF pill toggle (reference style: green ON / red OFF, white
 *  handle, white label). role=switch for assistive tech. */
function PillToggle({
  on,
  busy,
  disabled,
  onToggle,
  label,
}: {
  on: boolean;
  busy?: boolean;
  disabled?: boolean;
  onToggle: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={disabled ? "Requires the system.update capability (superadmin / ops)" : on ? `Turn ${label} off` : `Turn ${label} on`}
      disabled={disabled || busy}
      onClick={onToggle}
      className={cn(
        "relative h-8 w-16 shrink-0 rounded-full transition-colors duration-300",
        // Invisible hit-area extension (touch-target ≥44px without changing
        // the reference visual proportions).
        "before:absolute before:-inset-x-1 before:-inset-y-1.5 before:rounded-full before:content-['']",
        "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#00C4B4]",
        on ? "bg-[#22C55E]" : "bg-[#EF4444]",
        disabled || busy ? "cursor-not-allowed opacity-50" : "cursor-pointer"
      )}
    >
      {busy ? (
        <Loader2 className="absolute left-1/2 top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 animate-spin text-white" aria-hidden />
      ) : (
        <>
          <span
            aria-hidden
            className={cn(
              "absolute top-1 h-6 w-6 rounded-full bg-white shadow-md transition-all duration-300",
              on ? "left-[34px]" : "left-1"
            )}
          />
          <span
            aria-hidden
            className={cn(
              "absolute top-1/2 -translate-y-1/2 text-[10px] font-extrabold tracking-wider text-white",
              on ? "left-2.5" : "right-2"
            )}
          >
            {on ? "ON" : "OFF"}
          </span>
        </>
      )}
    </button>
  );
}

/** Small uppercase status pill (deployment history). */
function StatusPill({ tone, children }: { tone: "green" | "amber" | "red" | "blue" | "slate"; children: ReactNode }) {
  const map = {
    green: "bg-[#22C55E]",
    amber: "bg-[#F59E0B]",
    red: "bg-[#EF4444]",
    blue: "bg-[#2388D8]",
    slate: "bg-slate-400",
  } as const;
  return (
    <span className={cn("inline-flex items-center rounded-md px-2 py-1 text-[10px] font-extrabold uppercase tracking-wide text-white", map[tone])}>
      {children}
    </span>
  );
}

/** Soft status banner (mint success / blue info / amber warning / red alert). */
function NoteBanner({
  tone,
  icon,
  title,
  children,
  action,
}: {
  tone: "green" | "blue" | "amber" | "red";
  icon?: ReactNode;
  title?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  const skins = {
    green: "border-[#A7E8C4] bg-gradient-to-r from-[#E3F9EE] to-[#EAFBF4]",
    blue: "border-[#BBDFF5] bg-gradient-to-r from-[#E6F4FC] to-[#EEF8FD]",
    amber: "border-[#F3D9A4] bg-gradient-to-r from-[#FDF4E3] to-[#FEF9F0]",
    red: "border-[#F5C6C6] bg-gradient-to-r from-[#FDEBEB] to-[#FEF2F2]",
  } as const;
  return (
    <div className={cn("flex flex-wrap items-start gap-3 rounded-2xl border p-4", skins[tone])}>
      {icon ? <span className="mt-0.5 shrink-0">{icon}</span> : null}
      <div className="min-w-0 flex-1">
        {title ? <p className="text-[14.5px] font-bold text-[#10234F]">{title}</p> : null}
        <div className={cn("text-[12.5px] leading-relaxed text-[#41556F]", title && "mt-1")}>{children}</div>
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

/** Light error banner with a retry action. */
function ErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#F5C6C6] bg-[#FDEBEB] px-4 py-3">
      <p className="flex items-start gap-2 text-[13px] font-medium text-[#7A2E2E]">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden /> {message}
      </p>
      <Button
        size="sm"
        variant="outline"
        className="h-8 rounded-full border-[#F5C6C6] bg-white text-[12px] text-[#7A2E2E] hover:bg-red-50"
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}

/** Big green circular check (reference: 44px #22C55E, white check). */
function BigCheck({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#22C55E] shadow-[0_4px_12px_rgba(34,197,94,0.35)]",
        className
      )}
    >
      <Check className="h-6 w-6 text-white" strokeWidth={3} aria-hidden />
    </span>
  );
}

/* --------------------------------------------------------- service tiles */

function ServiceTile({
  icon: Icon,
  name,
  value,
  meta,
  context,
  contextTone = "amber",
  right,
}: {
  icon: typeof Server;
  name: string;
  value: { text: string; cls: string };
  meta: ReactNode;
  context?: ReactNode;
  contextTone?: "amber" | "red" | "slate";
  right: ReactNode;
}) {
  const ctxCls =
    contextTone === "amber" ? "text-[#9A6A15]" : contextTone === "red" ? "text-[#B3261E]" : "text-[#8A94A6]";
  return (
    <div className="flex flex-col rounded-2xl border border-[#E6EDF4] bg-white p-4 shadow-[0_1px_6px_rgba(25,60,120,0.04)] transition-shadow hover:shadow-[0_4px_14px_rgba(25,60,120,0.09)] sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#DDFBF4] to-[#E4FAFC] text-[#00C4B4]">
          <Icon className="h-6 w-6" aria-hidden />
        </span>
        {right}
      </div>
      <p className="mt-3 text-[15px] font-bold text-[#10234F]">{name}</p>
      <p className={cn("mt-1 text-[22px] font-extrabold leading-none", value.cls)}>{value.text}</p>
      <p className="mt-2 flex items-start gap-1.5 text-[12px] leading-snug text-[#8A94A6]">
        <ServerCog className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        <span className="min-w-0 break-words">{meta}</span>
      </p>
      {context ? <p className={cn("mt-1.5 text-[11px] leading-snug", ctxCls)}>{context}</p> : null}
    </div>
  );
}

/** Read-only status badge (Production App Server — never a toggle). */
function OnlineBadge({ tone, children }: { tone: "green" | "red" | "amber"; children: ReactNode }) {
  const map = { green: "bg-[#22C55E]", red: "bg-[#EF4444]", amber: "bg-[#F59E0B]" } as const;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-wide text-white",
        map[tone]
      )}
    >
      {children}
    </span>
  );
}

/* ------------------------------------------------------ headroom & charts */

/** Circular headroom gauge — teal→cyan arc from the bottom, big % center. */
function HeadroomDonut({ pct }: { pct: number }) {
  const r = 50;
  const c = 2 * Math.PI * r;
  const frac = Math.max(0, Math.min(100, pct)) / 100;
  return (
    <div className="relative h-40 w-40 shrink-0 sm:h-44 sm:w-44" role="img" aria-label={`Deployment headroom ${Math.round(pct)} percent`}>
      <svg viewBox="0 0 120 120" className="h-full w-full" focusable="false">
        <defs>
          <linearGradient id="nmf-donut-g" x1="0%" y1="100%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#00C4B4" />
            <stop offset="100%" stopColor="#0891B2" />
          </linearGradient>
        </defs>
        <circle cx="60" cy="60" r={r} fill="none" stroke="#E2EEF7" strokeWidth="13" />
        <circle
          cx="60"
          cy="60"
          r={r}
          fill="none"
          stroke="url(#nmf-donut-g)"
          strokeWidth="13"
          strokeLinecap="round"
          strokeDasharray={`${(frac * c).toFixed(2)} ${c.toFixed(2)}`}
          transform="rotate(90 60 60)"
          className="transition-all duration-700"
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-[32px] font-extrabold leading-none text-[#10234F] sm:text-[34px]">{Math.round(pct)}%</span>
        <span className="mt-1 text-[13px] text-[#8A94A6]">Headroom</span>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ stage list */

function StageIcon({ st }: { st: UpdateStageState }) {
  if (st.status === "in_progress") return <Loader2 className="h-[18px] w-[18px] shrink-0 animate-spin text-[#2388D8]" aria-hidden />;
  if (st.status === "completed") return <CheckCircle2 className="h-[18px] w-[18px] shrink-0 text-[#22C55E]" aria-hidden />;
  if (st.status === "failed") return <XCircle className="h-[18px] w-[18px] shrink-0 text-[#EF4444]" aria-hidden />;
  if (st.status === "skipped") return <MinusCircle className="h-[18px] w-[18px] shrink-0 text-slate-400" aria-hidden />;
  return <Clock className="h-[18px] w-[18px] shrink-0 text-slate-300" aria-hidden />;
}

function StageList({ stages }: { stages: UpdateStageState[] }) {
  return (
    <ol className="space-y-0">
      {stages.map((st, i) => (
        <li key={st.id} className="relative flex gap-3 pb-4 last:pb-0">
          {i < stages.length - 1 ? (
            <span
              aria-hidden
              className={cn(
                "absolute left-[9px] top-6 h-[calc(100%-1.1rem)] w-px",
                st.status === "completed" ? "bg-[#22C55E]/50" : "bg-[#DCEAF3]"
              )}
            />
          ) : null}
          <StageIcon st={st} />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <p className={cn("text-[13px] font-semibold", st.status === "pending" ? "text-slate-400" : "text-[#10234F]")}>
                {st.label}
              </p>
              {st.simulated ? (
                <span className="rounded bg-[#FDF4E3] px-1.5 py-0.5 text-[9px] font-extrabold uppercase tracking-wide text-[#9A6A15]">
                  simulated
                </span>
              ) : null}
            </div>
            {st.message ? <p className="mt-0.5 line-clamp-2 text-[11.5px] text-[#5A6B84]">{st.message}</p> : null}
            {st.startedAt ? (
              <p className="mt-0.5 text-[10.5px] text-[#8A94A6]">
                {fmtDT(st.startedAt)}
                {st.completedAt ? ` → ${new Date(st.completedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}` : ""}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/* --------------------------------------------------------------- commits */

/** Expandable pending-commit row (light theme). */
function CommitRow({ commit }: { commit: UpdateCommitInfo }) {
  const firstLine = commit.message.split("\n")[0];
  const rest = commit.message.split("\n").slice(1).join("\n").trim();
  const files = commit.files;
  return (
    <Collapsible className="rounded-xl border border-[#E6EDF4] bg-white">
      <CollapsibleTrigger className="flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-[#F7FAFD]">
        <ChevronDown
          className="mt-0.5 h-4 w-4 shrink-0 text-[#8A94A6] transition-transform data-[state=open]:rotate-180"
          aria-hidden
        />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-[#10234F]">{firstLine}</p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-[#8A94A6]">
            <span className="font-mono font-semibold text-[#0D9488]">{commit.shortSha}</span>
            <span>{commit.author}</span>
            <span>{fmtDT(commit.committedAt)}</span>
            {files.added + files.modified + files.deleted > 0 ? (
              <span className="text-slate-400">
                +{files.added} ~{files.modified} −{files.deleted}
              </span>
            ) : null}
          </p>
        </div>
        <a
          href={commit.url}
          target="_blank"
          rel="noreferrer"
          className="mt-0.5 shrink-0 text-[#8A94A6] transition-colors hover:text-[#2388D8]"
          aria-label={`View commit ${commit.shortSha} on GitHub`}
          onClick={(e) => e.stopPropagation()}
        >
          <ExternalLink className="h-4 w-4" aria-hidden />
        </a>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t border-[#EDF2F7] px-3 py-2.5">
        {rest ? (
          <pre className="mb-2 max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg bg-[#F7FAFD] p-2 font-mono text-[11px] leading-relaxed text-[#5A6B84]">
            {rest}
          </pre>
        ) : null}
        {commit.sampleFiles.length > 0 ? (
          <ul className={cn("max-h-32 space-y-0.5 overflow-y-auto font-mono text-[11px] text-[#8A94A6]", SCROLL)}>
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

/* -------------------------------------------------------- history table */

function HistoryTable({
  entries,
  limit,
  onOpen,
}: {
  entries: UpdateHistoryEntry[];
  limit: number;
  onOpen: (e: UpdateHistoryEntry) => void;
}) {
  const rows = entries.slice(0, limit);
  return (
    <div className={cn("overflow-y-auto max-h-[400px]", SCROLL)}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[440px] text-left text-[13px]">
          <thead className="sticky top-0 z-10">
            <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
              <th className="rounded-l-lg px-3 py-2.5">Environment</th>
              <th className="px-3 py-2.5">Commit / Revision</th>
              <th className="px-3 py-2.5">Status</th>
              <th className="rounded-r-lg px-3 py-2.5">Timestamp</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#EDF2F7]">
            {rows.map((h) => {
              const s = historyStatus(h.status);
              return (
                <tr
                  key={h.jobId}
                  tabIndex={0}
                  role="button"
                  aria-label={`View deployment ${h.targetShortSha} details`}
                  className="cursor-pointer bg-white transition-colors hover:bg-[#F7FAFD] focus-visible:bg-[#F7FAFD] focus-visible:outline-none"
                  onClick={() => onOpen(h)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpen(h);
                    }
                  }}
                >
                  <td className="px-3 py-2.5 align-top text-[#3A4A6B]">
                    Production
                    {h.safeMode ? <span className="ml-1 text-[10px] text-[#8A94A6]">(drill)</span> : null}
                  </td>
                  <td className="px-3 py-2.5 align-top">
                    <p className="font-mono font-semibold text-[#10234F]">{h.targetShortSha}</p>
                    <p className="mt-0.5 text-[11px] text-[#8A94A6]">
                      {fmtDuration(h.durationMs)} · {h.safeMode ? "simulated restart" : "live restart"}
                    </p>
                  </td>
                  <td className="px-3 py-2.5 align-top">
                    <StatusPill tone={s.tone}>{s.label}</StatusPill>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 align-top text-[12px] text-[#5A6B84]">
                    {fmtDT(h.startedAt)}
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 ? (
              <tr>
                <td colSpan={4} className="p-2">
                  <div className="rounded-xl border border-dashed border-[#C9DCEA] bg-[#F7FAFD] px-4 py-8 text-center">
                    <p className="text-[12.5px] text-[#5A6B84]">No deployments recorded yet — the first deploy will be listed here.</p>
                    <p className="mt-1 text-[10.5px] font-semibold uppercase tracking-widest text-[#8A94A6]">
                      Environment · Commit · Status · Timestamp
                    </p>
                  </div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ main view */

export function UpdateCenterView() {
  const me = useApp((s) => s.me);
  const role = me.loaded && me.admin ? me.admin.role : "";
  const canDeploy = roleHasCap(role, "system.update");

  // GITHUB CONNECTION MANAGER (2026-12-15): the Update Center now has TWO
  // tabs — "System Updates" (this view's entire existing body, unchanged) and
  // "GitHub Connection" (the connection manager). Tab state lives here so
  // ALL the existing polling hooks keep running regardless of the active tab
  // (a running deployment keeps being watched while an admin manages the
  // connection). The tab is a presentation split only — every existing
  // behavior contract is preserved verbatim.
  const [ucTab, setUcTab] = useState<"updates" | "connection">("updates");

  const now = useNow(30_000);
  const nowSecond = useNow(1_000); // countdown clock for the log unlock

  /* ------------------------------------------------------ service board */

  const [services, setServices] = useState<UpdateServicesData | null>(null);
  const [servicesLoading, setServicesLoading] = useState(false);
  const [servicesError, setServicesError] = useState<string | null>(null);

  // App process stats from the public liveness route (no DB).
  const [liveStats, setLiveStats] = useState<{
    rssMb: number;
    heapUsedMb: number;
    uptimeSec: number;
    eventLoopLagP95Ms: number;
  } | null>(null);

  /* --------------------------------------------------------- update check */

  const [check, setCheck] = useState<UpdateCheckData | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  /* ------------------------------------------------------- deployment job */

  const [job, setJob] = useState<UpdateJobState | null>(null);
  const [reconnectErrCount, setReconnectErrCount] = useState(0);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);
  const jobActive =
    job != null && !["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"].includes(job.status);
  /** True when an ACTIVE job has shown no state progress for 5+ minutes —
   *  the runner is the only writer of job state, so silence means it died
   *  (observed: the pre-portability wrapper failed at spawn on macOS and
   *  the banner wedged forever). Mirrors DEPLOYMENT_STALLED_FLAG_MS. */
  const jobStalled =
    jobActive &&
    job != null &&
    (job.updatedAt ? now - new Date(job.updatedAt).getTime() > 5 * 60_000 : job.startedAt != null);

  /* ------------------------------------------------------------- dialogs */

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [deploying, setDeploying] = useState(false);

  const [stopOpen, setStopOpen] = useState(false);
  const [stopReason, setStopReason] = useState(
    "Free memory for the deployment build — release builds need ~2.6 GB free at peak."
  );
  const [stopping, setStopping] = useState(false);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resuming, setResuming] = useState(false);

  const [pauseTarget, setPauseTarget] = useState<"chat" | "scheduler" | "all" | null>(null);
  const [pauseReason, setPauseReason] = useState(
    "Free memory for the deployment build — pausable services resume automatically once the deployment outcome is noted."
  );
  const [pausing, setPausing] = useState(false);
  const [resumeTarget, setResumeTarget] = useState<"chat" | "scheduler" | "all" | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);

  /* ------------------------------------------------------------- history */

  const [history, setHistory] = useState<UpdateHistoryData | null>(null);
  const [historyLimit, setHistoryLimit] = useState<number>(6);
  const [detailEntry, setDetailEntry] = useState<UpdateHistoryEntry | null>(null);

  /* ------------------------------------------------- deployment log (MFA) */

  const [logJobId, setLogJobId] = useState("latest");
  const [logData, setLogData] = useState<UpdateLogsData | null>(null);
  const [logLoading, setLogLoading] = useState(false);
  const [logUnlocked, setLogUnlocked] = useState(false);
  const [logUnlockedUntil, setLogUnlockedUntil] = useState<string | null>(null);
  const [logSearch, setLogSearch] = useState("");
  const [logErrorsOnly, setLogErrorsOnly] = useState(false);

  // Sandbox viewing context: when this console is served BY the dev server
  // (:3002), pausing it takes the operator's own page offline (the offline
  // overlay recovers it on revival). In production the admin UI is served by
  // the production app, which is never paused — so the note only shows when
  // the current origin IS the dev server.
  const [viaDevServer, setViaDevServer] = useState(false);
  useEffect(() => {
    setViaDevServer(window.location.port === "3002");
  }, []);

  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockPassword, setUnlockPassword] = useState("");
  const [unlockCode, setUnlockCode] = useState("");
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  // Pipeline Drill ⇄ LIVE toggle (Summary Bar → Pipeline pill). Going LIVE
  // is the privileged direction: password + live TOTP re-auth, enforced
  // SERVER-SIDE at /api/admin/updates/mode — the dialog only collects them.
  const [modeOpen, setModeOpen] = useState(false);
  const [modePassword, setModePassword] = useState("");
  const [modeCode, setModeCode] = useState("");
  const [modeBusy, setModeBusy] = useState(false);
  const [modeError, setModeError] = useState<string | null>(null);
  const [drillOpen, setDrillOpen] = useState(false);

  const logRef = useRef<HTMLPreElement | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /* ------------------------------------------------------------- fetchers */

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

  /** Status poll with reconnect/backoff semantics: any failure while a job
   *  is ACTIVE = "restarting" banner + exponential backoff, never an auth
   *  verdict. Idle failures retry quietly at 8 s. */
  const pollStatus = useCallback(async () => {
    try {
      const { data } = await apiGet<UpdateJobState | null>("/api/admin/updates/status");
      setJob(data);
      setReconnectErrCount(0);
      setStatusLoadError(null);
      if (data?.jobId) {
        try {
          window.localStorage.setItem(JOB_LS_KEY, data.jobId);
        } catch {
          /* private mode */
        }
      }
    } catch (e) {
      setReconnectErrCount((n) => n + 1);
      setStatusLoadError(e instanceof Error ? e.message : "status unavailable");
    }
  }, []);

  /** Fetch the sanitized deployment log for a job. The SERVER decides whether
   *  we may read it (403 MFA_REQUIRED without a live unlock grant) — the UI
   *  merely reflects the verdict. */
  const fetchLogs = useCallback(async (jobId: string) => {
    setLogLoading(true);
    try {
      const { data } = await apiGet<UpdateLogsData>(`/api/admin/updates/logs?jobId=${encodeURIComponent(jobId)}`);
      setLogData(data);
      setLogUnlocked(true);
      setLogUnlockedUntil(data.unlockedUntil ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.code === "MFA_REQUIRED") {
        setLogUnlocked(false);
        setLogUnlockedUntil(null);
        setLogData(null);
      } else if (e instanceof ApiError && (e.code === "NO_DEPLOYMENT" || e.code === "LOG_NOT_FOUND")) {
        // Gate passed — just nothing logged yet for that job.
        setLogUnlocked(true);
        setLogData(null);
      }
      /* other errors: keep the current view; the refresh control retries */
    } finally {
      setLogLoading(false);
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
    void fetchLogs("latest");
  }, [fetchServices, fetchLive, runCheck, fetchHistory, pollStatus, fetchLogs]);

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

  // When a job transitions to terminal → refresh check + history + services.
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

  // beforeunload guard ONLY while an update is running.
  useEffect(() => {
    if (!jobActive) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [jobActive]);

  // Live deployment log autoscroll.
  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [job?.logTail?.length]);

  // Log unlock expiry — re-lock the panel when the countdown reaches zero.
  useEffect(() => {
    if (logUnlocked && logUnlockedUntil && new Date(logUnlockedUntil).getTime() <= nowSecond) {
      setLogUnlocked(false);
      setLogUnlockedUntil(null);
      setLogData(null);
    }
  }, [nowSecond, logUnlocked, logUnlockedUntil]);

  /* ------------------------------------------------------------- actions */

  const startDeploy = async () => {
    if (!check?.latestSha || deploying) return;
    setDeploying(true);
    try {
      await apiSend("/api/admin/updates/install", "POST", { targetSha: check.latestSha });
      setConfirmOpen(false);
      try {
        window.localStorage.setItem(JOB_LS_KEY, "pending");
      } catch {
        /* private mode */
      }
      toast.success("Deployment started", {
        description: "The approved commit is being installed — live progress is shown in Application Updates.",
      });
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

  /** Force-fail a stalled deployment (POST /api/admin/updates/reset). The
   *  server refuses while the job is still progressing — the runner keeps
   *  sole mutation rights while it is alive. */
  const resetStalledDeployment = async () => {
    if (resetting || !job) return;
    setResetting(true);
    try {
      const res = await apiSend<{ reset: boolean; status: string; reason: string | null }>(
        "/api/admin/updates/reset",
        "POST",
      );
      if (res.reset) {
        toast.success("Stuck deployment cleared", {
          description: "The job is now marked as failed — a fresh deployment can be started.",
        });
      } else {
        toast.info("Nothing to reset", { description: res.reason ?? "No active deployment." });
      }
      await pollStatus();
      void fetchHistory();
    } catch (e) {
      toast.error("Could not reset the deployment", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setResetting(false);
    }
  };

  /** Stop the dev server FORCIBLY with a recorded reason (hold honored by the
   *  supervisor until a deployment outcome is noted, or a manual resume). */
  const stopDevServer = async () => {
    if (stopping) return;
    if (stopReason.trim().length < 8) {
      toast.error("A reason is required", {
        description: "The system records why the dev server was stopped — at least 8 characters.",
      });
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
   *  with a recorded reason. The PRODUCTION APP SERVER is never pausable. */
  const pauseServices = async () => {
    if (!pauseTarget || pausing) return;
    if (pauseReason.trim().length < 8) {
      toast.error("A reason is required", {
        description: "The system records why the services were paused — at least 8 characters.",
      });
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

  /** Resume paused services — releases the hold(s) and revives them. */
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

  /** MFA unlock for the deployment log (password + live TOTP, server-gated). */
  const unlockLog = async () => {
    if (unlocking) return;
    setUnlocking(true);
    setUnlockError(null);
    try {
      const res = await apiSend<UpdateLogsUnlockData>("/api/admin/updates/logs/unlock", "POST", {
        password: unlockPassword,
        code: unlockCode.trim(),
      });
      setLogUnlocked(true);
      setLogUnlockedUntil(res.unlockedUntil);
      setUnlockOpen(false);
      setUnlockPassword("");
      setUnlockCode("");
      toast.success("Deployment log unlocked", {
        description: `Open for ${Math.round(res.ttlMs / 60000)} minutes — it re-locks automatically.`,
      });
      await fetchLogs(logJobId);
    } catch (e) {
      setUnlockError(e instanceof Error ? e.message : String(e));
    } finally {
      setUnlocking(false);
    }
  };

  /** Switch the pipeline Drill ⇄ LIVE. LIVE sends the password + TOTP from
   *  the dialog (server re-authenticates + burns the step); drill is a safe
   *  de-escalation (session + cap only). Refreshes the check afterwards so
   *  the Pipeline pill, deploy dialog warnings and PAUSE ALL advisory all
   *  reflect the new posture. */
  const applyPipelineMode = async (mode: "live" | "drill") => {
    if (modeBusy) return;
    setModeBusy(true);
    setModeError(null);
    try {
      const res = await apiSend<UpdateModeData>("/api/admin/updates/mode", "POST", {
        mode,
        ...(mode === "live" ? { password: modePassword, code: modeCode.trim() } : {}),
      });
      setModeOpen(false);
      setDrillOpen(false);
      setModePassword("");
      setModeCode("");
      toast.success(
        mode === "live" ? "Pipeline is now LIVE" : "Pipeline returned to drill mode",
        {
          description:
            mode === "live"
              ? `Enabled by ${res.changedBy ?? "admin"} — deployments now activate the release and restart production services for real.`
              : "Deployments will simulate activation and restarts again — currently running services are untouched.",
        }
      );
      void runCheck();
    } catch (e) {
      setModeError(e instanceof Error ? e.message : String(e));
    } finally {
      setModeBusy(false);
    }
  };

  /** Lock the deployment log immediately (drops the server-side grant). */
  const lockLog = async () => {
    try {
      await apiSend("/api/admin/updates/logs/lock", "POST", {});
      setLogUnlocked(false);
      setLogUnlockedUntil(null);
      setLogData(null);
      toast.success("Deployment log locked");
    } catch (e) {
      toast.error("Could not lock", { description: e instanceof Error ? e.message : String(e) });
    }
  };

  const refreshAll = useCallback(() => {
    void fetchServices();
    void fetchLive();
    void runCheck();
    void fetchHistory();
    void pollStatus();
  }, [fetchServices, fetchLive, runCheck, fetchHistory, pollStatus]);

  /* -------------------------------------------------------------- derived */

  const reviewedSha = check?.latestSha ?? null;
  const pendingCount = check?.commitsAhead ?? 0;

  const devHold = services?.devServerHold ?? null;
  const memory = services?.memory ?? null;
  const app = services?.services.find((s) => s.id === "app") ?? null;
  const dev = services?.services.find((s) => s.id === "dev") ?? null;
  const chat = services?.services.find((s) => s.id === "chat") ?? null;
  const scheduler = services?.services.find((s) => s.id === "scheduler") ?? null;
  const devOnline = dev?.status === "online";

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
  const devRssMb = pausable.find((p) => p.id === "dev")?.rssMb ?? null;
  const chatRssMb = pausable.find((p) => p.id === "chat")?.rssMb ?? null;
  const schedRssMb = pausable.find((p) => p.id === "scheduler")?.rssMb ?? null;

  const roomPct = memory ? (memory.availableMb / memory.totalMb) * 100 : 0;
  const usedPct = memory ? Math.min(100, ((memory.totalMb - memory.availableMb) / memory.totalMb) * 100) : 0;
  const headroomSufficient = memory ? memory.availableMb >= 2600 : false;

  /** Production health for the summary pill + Deployment Status card. */
  const prodUnhealthy = services
    ? services.services.filter((s) => s.id !== "dev" && !s.healthy)
    : [];
  const prodHeld = services?.productionPaused ?? false;
  const productionHealthy = services?.productionHealthy ?? false;

  /** Build-headroom advisory next to the Deploy action. */
  const memoryHint = useMemo(() => {
    if (!check?.updateAvailable || !memory) return null;
    if (memory.availableMb >= 2600) {
      return (
        <NoteBanner tone="green" icon={<ShieldCheck className="h-4 w-4 text-[#22C55E]" aria-hidden />}>
          Build headroom: <span className="font-bold text-[#10234F]">{fmtGB(memory.availableMb)} free</span> — enough for the
          release build (~2.6 GB peak).
        </NoteBanner>
      );
    }
    return (
      <NoteBanner tone="amber" icon={<AlertTriangle className="h-4 w-4 text-[#F59E0B]" aria-hidden />}>
        Only <span className="font-bold text-[#10234F]">{fmtGB(memory.availableMb)} free</span> — the release build needs ~2.6
        GB and can be OOM-killed without headroom.{" "}
        {anyPausableRunning
          ? `Use PAUSE ALL in Deployment Headroom to free ≈${fmtMB(totalPausableMb > 0 ? totalPausableMb : 1100)} — services resume automatically once the deployment outcome is noted.`
          : "All pausable services are already paused."}
      </NoteBanner>
    );
  }, [check?.updateAvailable, memory, anyPausableRunning, totalPausableMb]);

  /** Filtered log lines (search + errors-only). */
  const filteredLogLines = useMemo(() => {
    let lines = logData?.lines ?? [];
    if (logErrorsOnly) {
      lines = lines.filter(
        (l) =>
          // Skip Next.js build-summary table rows (├ ƒ /api/…, └ ● /admin,
          // ┌ Route …) — those are SUCCESS output, and a route NAME that
          // happens to contain a keyword (e.g. /api/admin/payouts/[id]/fail)
          // must not trip the errors-only filter. Box-drawing glyphs at line
          // start only ever decorate tables; real error/warning lines never
          // begin with one.
          !/^\s*[\u2500-\u257F]/.test(l) &&
          /error|fail|warn|rollback|fatal|denied|refused|timeout/i.test(l)
      );
    }
    const q = logSearch.trim().toLowerCase();
    if (q) lines = lines.filter((l) => l.toLowerCase().includes(q));
    return lines;
  }, [logData, logErrorsOnly, logSearch]);

  const logCountdownMs = logUnlockedUntil ? new Date(logUnlockedUntil).getTime() - nowSecond : null;

  /* --------------------------------------------------------- render bits */

  /** The finished-run result — rendered in Application Updates until
   *  acknowledged: success summary or failure/rollback detail. */
  const terminalResult = useMemo(() => {
    if (!job || jobActive) return null;
    if (job.acknowledgedAt) return null;
    if (job.status === "succeeded") {
      return (
        <div className="space-y-3">
          <NoteBanner
            tone="green"
            icon={<BigCheck />}
            title="Update succeeded"
            action={job.safeMode ? <StatusPill tone="amber">SAFE-MODE DRILL</StatusPill> : null}
          >
            <p>
              Deployed <span className="font-mono font-semibold text-[#10234F]">{job.installedSha?.slice(0, 7) ?? job.targetShortSha}</span>{" "}
              (was <span className="font-mono">{job.previousSha?.slice(0, 7) ?? "—"}</span>) in {fmtDuration(job.durationMs)} —
              completed {job.completedAt ? fmtDT(job.completedAt) : "—"}.
            </p>
            <p className="mt-1">
              Current services: app {appHealthy ? "healthy" : "unhealthy"} · chat {chat?.healthy ? "healthy" : "unhealthy"} ·
              scheduler {scheduler?.healthy ? "healthy" : "unhealthy"}.
            </p>
          </NoteBanner>
          {canDeploy ? (
            <Button
              className="h-10 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-6 text-[13px] font-bold text-white hover:opacity-90"
              onClick={() => void acknowledge()}
            >
              Acknowledge
            </Button>
          ) : (
            <p className="text-[12px] text-[#8A94A6]">An administrator (superadmin/ops) can acknowledge this result.</p>
          )}
        </div>
      );
    }
    const rolledBack = job.status === "failed_rolled_back";
    const rollbackFailed = job.status === "rollback_failed";
    if (rolledBack || rollbackFailed || job.status === "failed") {
      return (
        <div className="space-y-3">
          <NoteBanner
            tone={rollbackFailed ? "red" : "amber"}
            icon={
              rollbackFailed ? (
                <XCircle className="h-8 w-8 text-[#EF4444]" aria-hidden />
              ) : (
                <AlertTriangle className="h-8 w-8 text-[#F59E0B]" aria-hidden />
              )
            }
            title={
              rollbackFailed
                ? "Update failed — rollback FAILED (manual intervention required)"
                : rolledBack
                  ? "Update failed — previous version restored"
                  : "Update failed — live application untouched"
            }
            action={job.safeMode ? <StatusPill tone="amber">SAFE-MODE DRILL</StatusPill> : null}
          >
            <p className="font-medium text-[#10234F]">{job.failureReason ?? "The deployment did not complete."}</p>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <div className="rounded-lg border border-black/5 bg-white/70 px-3 py-2">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Failed stage</p>
                <p className="mt-0.5 text-[12.5px] font-semibold capitalize text-[#10234F]">
                  {job.failureStage?.replace(/_/g, " ") ?? "—"}
                </p>
              </div>
              <div className="rounded-lg border border-black/5 bg-white/70 px-3 py-2">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Target commit</p>
                <p className="mt-0.5 font-mono text-[12.5px] font-semibold text-[#10234F]">{job.targetShortSha}</p>
              </div>
              <div className="rounded-lg border border-black/5 bg-white/70 px-3 py-2">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Previous commit</p>
                <p className="mt-0.5 font-mono text-[12.5px] font-semibold text-[#10234F]">{job.previousSha?.slice(0, 7) ?? "—"}</p>
              </div>
              <div className="rounded-lg border border-black/5 bg-white/70 px-3 py-2">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Rollback</p>
                <p className="mt-0.5 text-[12.5px] font-semibold capitalize text-[#10234F]">
                  {job.rollback.status}
                  {job.rollback.completedAt ? ` · ${fmtDT(job.rollback.completedAt)}` : ""}
                </p>
              </div>
            </div>
            {rollbackFailed ? (
              <p className="mt-2 rounded-lg bg-white/70 px-3 py-2 text-[12px] text-[#7A2E2E]">
                Automatic rollback did NOT verify healthy. Last recovery step: {job.rollback.lastStep ?? "—"}. Do not assume the
                previous version is serving — check the service tiles above and the deployment log, then follow the manual
                recovery procedure in the documentation.
              </p>
            ) : rolledBack ? (
              <p className="mt-2 rounded-lg bg-white/70 px-3 py-2 text-[12px] text-[#2F6B4F]">
                Restored to {job.rollback.restoredSha?.slice(0, 7) ?? job.previousSha?.slice(0, 7) ?? "—"} and verified healthy at{" "}
                {job.rollback.completedAt ? fmtDT(job.rollback.completedAt) : "—"}.
              </p>
            ) : (
              <p className="mt-2 text-[12px]">
                The failure happened before activation — the live application was never switched and services were not restarted.
              </p>
            )}
          </NoteBanner>
          {canDeploy ? (
            <Button
              variant="outline"
              className="h-10 rounded-full border-[#DCEAF3] bg-white px-6 text-[13px] font-bold text-[#10234F] hover:bg-[#F7FAFD]"
              onClick={() => void acknowledge()}
            >
              Acknowledge
            </Button>
          ) : (
            <p className="text-[12px] text-[#8A94A6]">An administrator (superadmin/ops) can acknowledge this result.</p>
          )}
        </div>
      );
    }
    return null;
  }, [job, jobActive, canDeploy, appHealthy, chat, scheduler]);

  /* ------------------------------------------------------------- render */

  // Summary-bar item.
  const summaryItem = (
    icon: ReactNode,
    label: string,
    value: ReactNode,
    valueCls?: string
  ): ReactNode => (
    <div className="flex min-w-[140px] flex-1 items-center gap-3 px-4 py-1.5">
      {icon}
      <div className="min-w-0">
        <p className="text-[11.5px] text-[#8A94A6]">{label}</p>
        <p className={cn("truncate text-[15.5px] font-bold text-[#10234F]", valueCls)}>{value}</p>
      </div>
    </div>
  );

  const prodPill = productionHealthy
    ? { cls: "from-[#22C55E] to-[#16A34A]", icon: <Leaf className="h-[18px] w-[18px]" aria-hidden />, label: "Production Healthy", shadow: "shadow-[0_6px_16px_rgba(34,197,94,0.35)]" }
    : prodHeld && appHealthy
      ? { cls: "from-[#F59E0B] to-[#D97706]", icon: <Pause className="h-[18px] w-[18px]" aria-hidden />, label: "Production Paused", shadow: "shadow-[0_6px_16px_rgba(245,158,11,0.35)]" }
      : { cls: "from-[#EF4444] to-[#DC2626]", icon: <AlertTriangle className="h-[18px] w-[18px]" aria-hidden />, label: "Needs Attention", shadow: "shadow-[0_6px_16px_rgba(239,68,68,0.35)]" };

  return (
    <div className="mx-auto w-full max-w-[1360px] space-y-5">
      {/* Global keyframes for the decorative waveform (injected once). */}
      <style>{`.nmf-wave{animation:nmf-wave-scroll 5s linear infinite}@keyframes nmf-wave-scroll{to{transform:translateX(-300px)}}`}</style>

      {/* ============================== CANVAS ============================== */}
      <div className="relative overflow-hidden rounded-[24px] border border-[#DCEAF3] bg-[#F7FAFD]">
        {/* soft decorative gradient blobs */}
        <div aria-hidden className="pointer-events-none absolute inset-0">
          <div className="absolute -right-28 -top-36 h-[420px] w-[420px] rounded-full bg-gradient-to-br from-[#C9F2EC]/80 via-[#A8E8E0]/40 to-transparent blur-3xl" />
          <div className="absolute -left-24 -top-20 h-[280px] w-[280px] rounded-full bg-[#DDFBF4]/70 blur-3xl" />
          <div className="absolute -bottom-24 right-1/4 h-[240px] w-[380px] rounded-full bg-[#E4FAFC]/80 blur-3xl" />
        </div>

        <div className="relative space-y-5 p-4 sm:p-6 lg:p-7">
          {/* ------------------------------ HEADER ------------------------------ */}
          <header className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex min-w-0 items-center gap-3.5 sm:gap-4">
              <div className="flex shrink-0 flex-col items-center gap-1 pl-1">
                <NomofeeMark className="h-9 w-9" />
                <span className="text-[10px] font-extrabold tracking-[0.22em] text-[#0D9488]">NOMOFEE</span>
              </div>
              <div aria-hidden className="hidden h-14 w-px bg-[#D7E1EC] sm:block" />
              <div aria-hidden className="hidden h-14 w-14 shrink-0 items-center justify-center rounded-full bg-[#D3F5EF] sm:flex">
                <Activity className="h-7 w-7 text-[#14B8A6]" />
              </div>
              <div className="min-w-0">
                <h1 className="text-[20px] font-extrabold leading-tight tracking-tight text-[#10234F] sm:text-[27px]">
                  System Update Center
                </h1>
                <p className="mt-0.5 text-[12px] text-[#6B7A94] sm:text-[13px]">
                  Monitor platform health, manage services and oversee system deployments.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <span className="flex h-9 items-center gap-2 rounded-full bg-[#DCF5E3] px-3.5">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#22C55E]" />
                </span>
                <span className="text-[13px] font-semibold text-[#1E9E50]">Live</span>
              </span>
              <div aria-hidden className="hidden h-8 w-px bg-[#D7E1EC] sm:block" />
              <div className="hidden text-right sm:block">
                <p className="text-[11px] text-[#8A94A6]">Last Updated</p>
                <p className="text-[13px] font-semibold text-[#2A3550]">
                  {services?.checkedAt ? fmtDT(services.checkedAt) : "—"}
                </p>
              </div>
              <button
                type="button"
                onClick={refreshAll}
                disabled={servicesLoading || checking}
                className="flex h-11 items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-5 text-[13.5px] font-semibold text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.10)] transition-shadow hover:shadow-[0_4px_12px_rgba(20,50,100,0.16)] disabled:opacity-60"
              >
                <RefreshCw
                  className={cn("h-4 w-4 text-[#2388D8]", (servicesLoading || checking) && "animate-spin")}
                  aria-hidden
                />
                Refresh
              </button>
            </div>
          </header>

          {/* --------------------------- TAB BAR ---------------------------- */}
          {/* System Updates | GitHub Connection — the feature spec's two-tab
              navigation INSIDE the Update Center (never a separate menu item).
              Both tabs are visible to every admin role; the GitHub Connection
              tab itself degrades read-only for non-managers (server-enforced). */}
          <div role="tablist" aria-label="Update Center sections" className="flex flex-wrap items-center gap-1.5 rounded-full bg-[#EEF3F8] p-1.5">
            <button
              type="button"
              role="tab"
              aria-selected={ucTab === "updates"}
              onClick={() => setUcTab("updates")}
              className={cn(
                "flex h-9 items-center gap-2 rounded-full px-4 text-[13px] font-bold transition-all",
                ucTab === "updates" ? "bg-white text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.12)]" : "text-[#5A6B84] hover:text-[#10234F]"
              )}
            >
              <Rocket className="h-4 w-4" aria-hidden /> System Updates
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ucTab === "connection"}
              onClick={() => setUcTab("connection")}
              className={cn(
                "flex h-9 items-center gap-2 rounded-full px-4 text-[13px] font-bold transition-all",
                ucTab === "connection" ? "bg-white text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.12)]" : "text-[#5A6B84] hover:text-[#10234F]"
              )}
            >
              <GitBranch className="h-4 w-4" aria-hidden /> GitHub Connection
            </button>
          </div>

          {/* ---- TAB CONTENT split point: everything above (canvas with
                header + tab bar + summary strip + live banners) stays common
                Update Center chrome on BOTH tabs; the System Updates body
                below swaps for the GitHub Connection manager. ---- */}

          {/* -------------------------- SUMMARY BAR -------------------------- */}
          <div className={cn(CARD, "flex flex-wrap items-center gap-y-2 px-2 py-3 sm:px-3")}>
            {summaryItem(
              <Layers className="h-[22px] w-[22px] shrink-0 text-[#3B82F6]" aria-hidden />,
              "Running Time",
              fmtUptime(liveStats?.uptimeSec)
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <GitBranch className="h-[22px] w-[22px] shrink-0 text-[#2563EB]" aria-hidden />,
              "Branch",
              check?.repo.branch ?? "—"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <CheckCircle2 className="h-[22px] w-[22px] shrink-0 text-[#22C55E]" aria-hidden />,
              "Last Checked",
              check ? relativeAge(check.lastCheckAt, now) : "—"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {/* Pipeline mode — Drill ⇄ Live toggle. Clicking DRILL (with the
                system.update cap) opens the password + MFA re-auth dialog;
                clicking LIVE confirms the safe return to drill. Enforcement
                is server-side at /api/admin/updates/mode. */}
            <div className="flex min-w-[140px] flex-1 items-center gap-3 px-4 py-1.5">
              <Zap className="h-[22px] w-[22px] shrink-0 text-[#FACC15]" aria-hidden />
              <div className="min-w-0">
                <p className="text-[11.5px] text-[#8A94A6]">Pipeline</p>
                {canDeploy && check ? (
                  <button
                    type="button"
                    onClick={() => (check.safeMode ? setModeOpen(true) : setDrillOpen(true))}
                    disabled={modeBusy || jobActive}
                    title={
                      (check.modeChangedAt ? `Last switched ${fmtDT(check.modeChangedAt)} by ${check.modeChangedBy}` : "Default posture (environment)") +
                      (jobActive ? " — disabled while a deployment is running" : check.safeMode ? " — click to go LIVE (password + MFA)" : " — click to return to drill")
                    }
                    aria-label={check.safeMode ? "Pipeline is in drill mode — switch to LIVE (requires password and MFA)" : "Pipeline is LIVE — return to drill mode"}
                    className={cn(
                      "mt-0.5 flex items-center gap-1.5 rounded-full border px-2.5 py-[3px] text-[11px] font-extrabold tracking-wide transition hover:brightness-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#00C4B4]/40 disabled:cursor-not-allowed disabled:opacity-50",
                      check.safeMode
                        ? "border-[#FDE68A] bg-[#FEF3C7] text-[#B45309]"
                        : "border-[#A7F3D0] bg-[#D1FAE5] text-[#047857]"
                    )}
                  >
                    {check.safeMode ? (
                      <>
                        <span className="h-1.5 w-1.5 rounded-full bg-[#F59E0B]" aria-hidden />
                        DRILL
                        <LockKeyhole className="h-3 w-3" aria-hidden />
                      </>
                    ) : (
                      <>
                        <span className="relative flex h-1.5 w-1.5" aria-hidden>
                          <span className="absolute h-full w-full animate-ping rounded-full bg-[#10B981] opacity-60" />
                          <span className="relative h-1.5 w-1.5 rounded-full bg-[#10B981]" />
                        </span>
                        LIVE
                      </>
                    )}
                  </button>
                ) : (
                  <p className={cn("truncate text-[15.5px] font-bold", check ? (check.safeMode ? "text-[#B45309]" : "text-[#1E9E50]") : "text-[#10234F]")}>
                    {check ? (check.safeMode ? "Drill" : "Live") : "—"}
                  </p>
                )}
              </div>
            </div>
            <div className="flex min-w-[210px] flex-1 justify-end px-2">
              <a
                href="#nmf-services"
                className={cn(
                  "flex h-12 items-center gap-2.5 rounded-full bg-gradient-to-r pl-2.5 pr-4 text-white transition-transform hover:scale-[1.02]",
                  prodPill.cls,
                  prodPill.shadow
                )}
                aria-label="Production status — jump to service details"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/25">
                  {prodPill.icon}
                </span>
                <span className="text-[14.5px] font-bold">{prodPill.label}</span>
                <ChevronRight className="h-4 w-4" aria-hidden />
              </a>
            </div>
          </div>

          {/* Reconnect banner — active job + failing polls (restart window). */}
          {jobActive && reconnectErrCount > 0 ? (
            <div
              role="status"
              className="flex flex-wrap items-center gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3"
            >
              <Loader2 className="h-4 w-4 animate-spin text-amber-600" aria-hidden />
              <p className="text-[13px] font-semibold text-amber-900">
                System restarting — waiting for services to reconnect… (retrying every{" "}
                {Math.min(2 * 2 ** (reconnectErrCount - 1), 15)}s)
              </p>
            </div>
          ) : null}

          {/* Service probe failure (initial load only). */}
          {servicesError && !services ? (
            <ErrorBanner message={servicesError} onRetry={() => void fetchServices()} />
          ) : null}
        </div>
      </div>

      {/* ---- TAB BODY: the System Updates grid + dialogs render ONLY on the
            updates tab; the GitHub Connection manager takes their place. All
            existing behavior contracts live in the fragment below, untouched. */}
      {ucTab === "connection" ? (
        <GithubConnectionTab />
      ) : (
        <>

      {/* ============================ MAIN GRID ============================ */}
      {/* grid-cols-1 base = minmax(0,1fr) — without it the implicit auto track
          pins to the widest card's min-content (the history table) and breaks
          mobile with a page-wide horizontal scroll. Two columns ≥1280px only.
          minmax(0,…) lets BOTH tracks shrink below their content's min-width —
          bare `fr` tracks pin to min-content and pushed the right column
          (Headroom/History) past the viewport edge (2026-12-09 fix).
          1024–1279 stacks single-column instead of squeezing two columns.
          1.18fr keeps the left column slightly narrower so Headroom + History
          get more room. */}
      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)]">
        {/* ---------------------- SERVICES OVERVIEW ---------------------- */}
        <SectionCard
          id="nmf-services"
          icon={Layers}
          iconCls="text-[#10B981]"
          title="Services Overview"
          actions={
            <span className="flex items-center gap-1.5 rounded-full bg-[#F0F9FB] px-3 py-1 text-[11px] font-semibold text-[#0D9488]">
              <span className="relative flex h-1.5 w-1.5">
                <span className="absolute h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
                <span className="relative h-1.5 w-1.5 rounded-full bg-[#22C55E]" />
              </span>
              Live · refreshes every 15 s
            </span>
          }
        >
          {!services ? (
            <div className="grid gap-4 sm:grid-cols-2">
              {Array.from({ length: 4 }, (_, i) => (
                <div key={i} className="h-[168px] animate-pulse rounded-2xl bg-[#F0F6FA]" />
              ))}
            </div>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                {/* A. Production App Server — ALWAYS ON, read-only, NO toggle.
                    It hosts this very admin UI and is never pausable. */}
                <ServiceTile
                  icon={Server}
                  name="Production App Server"
                  value={tileValue(app, false)}
                  meta={
                    liveStats
                      ? nb(`RSS ${Math.round(liveStats.rssMb)} MB`, "·", `Lag ${liveStats.eventLoopLagP95Ms?.toFixed?.(1) ?? "—"} ms`, "· Port 3000")
                      : "Port 3000 · probe /api/health/live"
                  }
                  context={`Protected production service — always on · uptime ${fmtUptime(liveStats?.uptimeSec)}.`}
                  contextTone="slate"
                  right={
                    <OnlineBadge tone={app?.status === "online" ? "green" : app?.status === "degraded" ? "amber" : "red"}>
                      {app?.status === "online" ? "Online" : SERVICE_STATUS_LABEL[app?.status ?? "unknown"]}
                    </OnlineBadge>
                  }
                />

                {/* B. Development Server — toggle (stop w/ reason / resume). */}
                <ServiceTile
                  icon={Code2}
                  name="Development Server"
                  value={tileValue(dev, !!devHold?.active)}
                  meta={nb("Port 3002", "·", devOnline ? "Running" : devHold?.active ? "Held" : "Down", devRssMb ? `· ~${fmtMB(devRssMb)} RSS` : null)}
                  context={
                    devHold?.active ? (
                      <>
                        “{devHold.reason ?? "Held for deployment headroom"}” — {devHold.requestedBy ?? "system"} ·{" "}
                        {devHold.requestedAt ? relativeAge(devHold.requestedAt, now) : ""}. Stays down until a deployment
                        outcome is noted (or a manual resume).
                      </>
                    ) : devOnline ? (
                      "Stopping it frees ~1 GB of headroom for the release build peak (~2.6 GB)."
                    ) : (
                      "Offline, no hold active — the supervisor normally revives it within ~30 s."
                    )
                  }
                  contextTone={devHold?.active ? "amber" : devOnline ? "slate" : "red"}
                  right={
                    <PillToggle
                      label="Development server"
                      on={devOnline && !devHold?.active}
                      busy={stopping || resuming}
                      disabled={!canDeploy}
                      onToggle={() => (devOnline && !devHold?.active ? setStopOpen(true) : setResumeOpen(true))}
                    />
                  }
                />

                {/* C. Chat Hub Server — toggle (pause w/ reason / resume). */}
                <ServiceTile
                  icon={MessageSquare}
                  name="Chat Hub Server"
                  value={tileValue(chat, !!auxHolds?.chat?.active)}
                  meta={nb("Port 3003", "·", chatOnline ? "Handshake OK" : auxHolds?.chat?.active ? "Held" : "Down", chatRssMb ? `· ~${fmtMB(chatRssMb)} RSS` : null)}
                  context={
                    auxHolds?.chat?.active ? (
                      <>
                        “{auxHolds.chat.reason ?? "Paused for deployment headroom"}” — {auxHolds.chat.requestedBy ?? "system"} ·{" "}
                        {auxHolds.chat.requestedAt ? relativeAge(auxHolds.chat.requestedAt, now) : ""}. Resumes automatically
                        when a deployment outcome is noted.
                      </>
                    ) : chatOnline ? (
                      "Buyer & seller chat is live. Pausing takes chat offline until the deployment outcome is noted."
                    ) : (
                      "Not running, no hold active — an administrator can start it from here."
                    )
                  }
                  contextTone={auxHolds?.chat?.active ? "amber" : chatOnline ? "slate" : "red"}
                  right={
                    <PillToggle
                      label="Chat hub server"
                      on={chatOnline && !auxHolds?.chat?.active}
                      busy={pausing || resumingId === "chat"}
                      disabled={!canDeploy}
                      onToggle={() =>
                        chatOnline && !auxHolds?.chat?.active ? setPauseTarget("chat") : setResumeTarget("chat")
                      }
                    />
                  }
                />

                {/* D. Scheduler / Cron Rail — toggle (pause w/ reason / resume). */}
                <ServiceTile
                  icon={CalendarClock}
                  name="Scheduler / Cron Rail"
                  value={tileValue(scheduler, !!auxHolds?.scheduler?.active)}
                  meta={nb("Port 3005", "·", schedulerOnline ? "Active" : auxHolds?.scheduler?.active ? "Held" : "Down", schedRssMb ? `· ~${fmtMB(schedRssMb)} RSS` : null)}
                  context={
                    auxHolds?.scheduler?.active ? (
                      <>
                        “{auxHolds.scheduler.reason ?? "Paused for deployment headroom"}” —{" "}
                        {auxHolds.scheduler.requestedBy ?? "system"} ·{" "}
                        {auxHolds.scheduler.requestedAt ? relativeAge(auxHolds.scheduler.requestedAt, now) : ""}. Cron ticks
                        resume when the deployment outcome is noted.
                      </>
                    ) : schedulerOnline ? (
                      "Cron ticks (expiry sweeps, refunds, webhook retries) are running."
                    ) : (
                      "Not running, no hold active — an administrator can start it from here."
                    )
                  }
                  contextTone={auxHolds?.scheduler?.active ? "amber" : schedulerOnline ? "slate" : "red"}
                  right={
                    <PillToggle
                      label="Scheduler / cron rail"
                      on={schedulerOnline && !auxHolds?.scheduler?.active}
                      busy={pausing || resumingId === "scheduler"}
                      disabled={!canDeploy}
                      onToggle={() =>
                        schedulerOnline && !auxHolds?.scheduler?.active
                          ? setPauseTarget("scheduler")
                          : setResumeTarget("scheduler")
                      }
                    />
                  }
                />
              </div>
              {!canDeploy ? (
                <p className="mt-3 text-[11.5px] text-[#8A94A6]">
                  Service controls require the system.update capability (superadmin / operations). The Production App Server is
                  always on and never pausable.
                </p>
              ) : (
                <p className="mt-3 text-[11.5px] text-[#8A94A6]">
                  The Production App Server is permanently protected — it has no shutdown control and is never included in
                  pause operations.
                </p>
              )}
            </>
          )}
        </SectionCard>

        {/* -------------------- DEPLOYMENT HEADROOM -------------------- */}
        <SectionCard
          icon={Rocket}
          iconCls="text-[#3B82F6]"
          title="Deployment Headroom"
          actions={
            <span className="text-[11px] text-[#8A94A6]">
              Checked {services?.checkedAt ? relativeAge(services.checkedAt, now) : "—"}
            </span>
          }
        >
          {!memory ? (
            // PORTABILITY (2026-12-29): host memory telemetry unavailable
            // (unsupported platform / binaries not found) — say so instead of
            // an endlessly pulsing skeleton that reads as a broken section.
            <div className="flex h-[300px] flex-col items-center justify-center gap-3 rounded-2xl bg-[#F0F6FA] px-8 text-center">
              <p className="text-[13px] font-bold text-[#10234F]">Memory telemetry unavailable on this host</p>
              <p className="text-[12px] leading-relaxed text-[#8A94A6]">
                The headroom gauge reads OS memory statistics (Linux: /proc/meminfo · macOS: sysctl + vm_stat). The
                pause controls below still work — only the free-memory advisory is hidden. If this persists on a
                supported host, check that <code className="rounded bg-white px-1 py-0.5">sysctl</code> and{" "}
                <code className="rounded bg-white px-1 py-0.5">vm_stat</code> are runnable from the app&apos;s shell.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-col items-center gap-5 sm:flex-row sm:gap-6">
                <HeadroomDonut pct={roomPct} />
                <div className="min-w-0 flex-1">
                  <p className="text-[26px] font-extrabold leading-none text-[#10234F]">
                    {fmtGB(memory.availableMb)} <span className="text-[16px] font-bold">FREE</span>
                  </p>
                  <p className="mt-1 text-[13px] text-[#8A94A6]">of {fmtGB(memory.totalMb)} total</p>
                  <div className="mt-4">
                    <div className="h-2.5 w-full overflow-hidden rounded-full bg-[#E6EEF6]">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] transition-all duration-700"
                        style={{ width: `${usedPct}%` }}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12px]">
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden className="h-2.5 w-2.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2]" />
                        <span className="font-bold text-[#10234F]">In Use</span>{" "}
                        <span className="text-[#8A94A6]">{fmtGB(memory.totalMb - memory.availableMb)}</span>
                      </span>
                      <span className="flex items-center gap-1.5">
                        <span aria-hidden className="h-2.5 w-2.5 rounded-full bg-[#A5E6DE]" />
                        <span className="font-bold text-[#10234F]">Free</span>{" "}
                        <span className="text-[#8A94A6]">{fmtGB(memory.availableMb)}</span>
                      </span>
                    </div>
                  </div>
                </div>
              </div>

            </>
          )}

          {/* PAUSE ALL — pauses ONLY eligible non-production services (dev +
              chat + scheduler); the app on :3000 is never touched. Rendered
              OUTSIDE the memory ternary (2026-12-29) so the controls remain
              usable even when host memory telemetry is unavailable. */}
          <div className="mt-5 rounded-2xl bg-gradient-to-r from-[#DDFBF4] to-[#E4FAFC] p-2.5">
                <button
                  type="button"
                  disabled={!canDeploy || !anyPausableRunning || pausing}
                  onClick={() => setPauseTarget("all")}
                  title={
                    !canDeploy
                      ? "Requires the system.update capability (superadmin / ops)"
                      : !anyPausableRunning
                        ? "All pausable services are already paused or down"
                        : "Pause dev server, chat hub and scheduler (production is never paused)"
                  }
                  className="mx-auto flex h-11 w-full max-w-[320px] items-center justify-center gap-2.5 rounded-full bg-white text-[13px] font-extrabold tracking-[0.08em] text-[#0D9488] shadow-[0_2px_8px_rgba(20,50,100,0.10)] transition-shadow hover:shadow-[0_4px_14px_rgba(20,50,100,0.18)] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {pausing ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                  ) : (
                    <Pause className="h-4 w-4" aria-hidden />
                  )}
                  PAUSE ALL
                </button>
                {anyHeld ? (
                  <button
                    type="button"
                    disabled={!canDeploy || resumingId === "all"}
                    onClick={() => setResumeTarget("all")}
                    className="mx-auto mt-2 flex items-center gap-1.5 text-[11.5px] font-semibold text-[#0D9488] hover:underline disabled:opacity-50"
                  >
                    {resumingId === "all" ? (
                      <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    ) : (
                      <Play className="h-3 w-3" aria-hidden />
                    )}
                    Resume all paused services
                  </button>
                ) : null}
              </div>

          {/* Sufficiency info panel — memory-gated (it quotes the figures). */}
          {memory ? (
            <>
              {/* (soft mint→cyan + lightbulb). */}
              <div className="mt-3 flex items-start gap-3 rounded-2xl bg-gradient-to-r from-[#DDFBF4] to-[#E4FAFC] p-4">
                <Lightbulb className="mt-0.5 h-6 w-6 shrink-0 text-[#FACC15]" aria-hidden />
                <p className="text-[12.5px] leading-relaxed text-[#2F5F4D]">
                  <span className="font-bold text-[#10234F]">Release builds need ~2.6 GB at peak.</span>{" "}
                  {headroomSufficient ? (
                    <>Current headroom is sufficient — you can deploy right away.</>
                  ) : (
                    <>
                      Only {fmtGB(memory.availableMb)} free. Possible now: {pausableSummary}. Pausing everything frees ≈
                      {fmtMB(totalPausableMb)} — services resume automatically once a deployment outcome is noted.
                    </>
                  )}
                </p>
              </div>
            </>
          ) : null}
        </SectionCard>

        {/* --------------------- APPLICATION UPDATES --------------------- */}
        <SectionCard
          icon={RefreshCw}
          iconCls="text-[#10B981]"
          title="Application Updates"
          actions={
            <button
              type="button"
              onClick={() => void runCheck()}
              disabled={checking}
              className="flex h-9 items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-4 text-[12.5px] font-semibold text-[#10234F] shadow-[0_2px_6px_rgba(20,50,100,0.08)] transition-shadow hover:shadow-[0_4px_10px_rgba(20,50,100,0.14)] disabled:opacity-60"
            >
              <RefreshCw className={cn("h-3.5 w-3.5 text-[#00C4B4]", checking && "animate-spin")} aria-hidden />
              {checking ? "Checking…" : "Check for Updates"}
            </button>
          }
        >
          <div className="space-y-4">
            {/* Live deployment progress (9-stage stepper + terminal log). */}
            {jobActive && job ? (
              <>
                <NoteBanner
                  tone="blue"
                  icon={<Rocket className="h-8 w-8 text-[#2388D8]" aria-hidden />}
                  title={`Deployment in progress — ${job.status.replace(/_/g, " ")}`}
                  action={job.safeMode ? <StatusPill tone="amber">SAFE-MODE DRILL</StatusPill> : null}
                >
                  Installing approved commit{" "}
                  <span className="font-mono font-semibold text-[#10234F]">{job.targetShortSha}</span> — started{" "}
                  {job.startedAt ? fmtDT(job.startedAt) : "—"}. Production services may briefly become unavailable while they
                  restart.
                </NoteBanner>

                {/* STALLED-DEPLOYMENT ESCAPE HATCH (2026-12-30): a runner that
                    died before starting wedges the banner above forever (the
                    runner is the only writer). After 5 min of no state
                    progress, offer the manual reset — the status poll's
                    automatic reaper force-fails at 15 min regardless. */}
                {jobStalled ? (
                  <NoteBanner
                    tone="amber"
                    icon={<AlertTriangle className="h-8 w-8 text-[#D97706]" aria-hidden />}
                    title="This deployment appears stalled"
                    action={
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 rounded-full border-[#F3D9A4] bg-white px-3.5 text-[12px] font-bold text-[#B45309] hover:bg-[#FFF9EE]"
                        disabled={resetting || !canDeploy}
                        title={canDeploy ? "Mark this job as failed and release the deployment lock" : "Requires the system.update capability"}
                        onClick={() => void resetStalledDeployment()}
                      >
                        {resetting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <Undo2 className="h-3.5 w-3.5" aria-hidden />}
                        Reset stuck deployment
                      </Button>
                    }
                  >
                    No progress since{" "}
                    <span className="font-semibold text-[#10234F]">{job.updatedAt ? fmtDT(job.updatedAt) : "—"}</span> (
                    {job.updatedAt ? relativeAge(job.updatedAt, now) : "unknown"}). The runner either never started or
                    died — the job will be auto-failed after 15 minutes of silence, or you can clear it now; a fresh
                    deploy can then be started.
                  </NoteBanner>
                ) : null}
                <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
                  <StageList stages={job.stages} />
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <p className="flex items-center gap-1.5 text-[12px] font-bold uppercase tracking-wide text-[#5A6B84]">
                        <Terminal className="h-3.5 w-3.5" aria-hidden /> Deployment log
                      </p>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 rounded-full border-[#DCEAF3] bg-white px-3 text-[11px] text-[#5A6B84] hover:bg-[#F7FAFD]"
                        disabled={!job.logTail?.length}
                        onClick={() => void copyToClipboard(job.logTail.join("\n"), "Deployment log")}
                      >
                        <Copy className="h-3 w-3" aria-hidden /> Copy
                      </Button>
                    </div>
                    <pre
                      ref={logRef}
                      className={cn(
                        "max-h-64 overflow-y-auto whitespace-pre-wrap break-all rounded-2xl bg-[#0F2440] p-3.5 font-mono text-[11px] leading-relaxed text-[#BFE7FA]",
                        SCROLL
                      )}
                      aria-label="Live deployment log tail"
                    >
                      {job.logTail?.length ? job.logTail.join("\n") : "Waiting for runner output…"}
                    </pre>
                  </div>
                </div>
              </>
            ) : null}

            {/* Terminal result — until acknowledged. */}
            {terminalResult}

            {/* Update review (idle states). */}
            {!jobActive && !terminalResult ? (
              checkError && !check ? (
                <ErrorBanner message={checkError} onRetry={() => void runCheck()} />
              ) : !check ? (
                <div className="h-24 animate-pulse rounded-2xl bg-[#F0F6FA]" />
              ) : check.degraded ? (
                <NoteBanner tone="amber" icon={<AlertTriangle className="h-8 w-8 text-[#F59E0B]" aria-hidden />} title="Update check unavailable">
                  <p>
                    Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked{" "}
                    {relativeAge(check.lastCheckAt, now)} —{" "}
                    {(check.degradedReason ?? "GitHub comparison failed").replace(/\.$/, "")}. No update will be offered
                    while the check cannot complete reliably.
                  </p>
                  {/* 2026-12-12 — disambiguate the most common (and benign)
                      degraded cause: the running build's commit simply hasn't
                      been pushed to the configured repository yet. The generic
                      sentence read like a malfunction; this tells the admin
                      exactly what to do. */}
                  {check.degradedReason?.includes("not present in the configured repository history") && check.runningShortSha ? (
                    <p className="mt-1.5">
                      The running build{" "}
                      <code className="rounded bg-[#FDF4E3] px-1 font-mono text-[11px]">{check.runningShortSha}</code>{" "}
                      ({check.runningShaSource === "build-env"
                        ? "stamped at boot"
                        : check.runningShaSource === "git-head"
                          ? "from the live checkout's git HEAD"
                          : "active release"}) is not on {check.repo.branch} at {check.repo.owner}/{check.repo.name} yet.
                      This usually means the newest local commits have not been pushed — push them to the repository, then
                      re-check. This is a safety hold, not a malfunction: the updater refuses to compare against a history
                      it cannot verify.
                    </p>
                  ) : null}
                </NoteBanner>
              ) : !check.updateAvailable ? (
                <div className="relative overflow-hidden rounded-2xl bg-gradient-to-r from-[#E3F9EE] to-[#E9FBF5] p-4 sm:p-5">
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-0 rounded-2xl opacity-50"
                    style={{
                      backgroundImage:
                        "repeating-linear-gradient(115deg, rgba(255,255,255,0.55) 0 14px, transparent 14px 34px)",
                    }}
                  />
                  <div className="relative flex items-start gap-3.5">
                    <BigCheck />
                    <div className="min-w-0 flex-1">
                      <p className="text-[15.5px] font-bold text-[#10234F]">You are up to date</p>
                      <p className="mt-1 text-[12.5px] leading-relaxed text-[#41556F]">
                        Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked{" "}
                        {relativeAge(check.lastCheckAt, now)}.
                      </p>
                      <p className="mt-0.5 text-[12.5px] leading-relaxed text-[#41556F]">
                        Production is running{" "}
                        <span className="font-mono font-semibold text-[#0D9488]">{check.runningShortSha}</span> — the latest
                        commit on {check.repo.branch}
                        {check.commitsBehind > 0
                          ? ` (the branch is ${check.commitsBehind} commit(s) BEHIND the running build — history rewrite? investigate before deploying)`
                          : ""}
                        .
                      </p>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  <NoteBanner
                    tone="blue"
                    icon={<ArrowDownToLine className="h-8 w-8 text-[#2388D8]" aria-hidden />}
                    title={`Update available — ${pendingCount} commit${pendingCount === 1 ? "" : "s"} ahead`}
                  >
                    Repository {check.repo.owner}/{check.repo.name} · branch {check.repo.branch} · last checked{" "}
                    {relativeAge(check.lastCheckAt, now)}. Installed {check.runningShortSha ?? "unknown"} → latest{" "}
                    {check.latestShortSha}.
                  </NoteBanner>
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                    {[
                      { label: "Installed version", value: check.runningShortSha ?? "unknown", mono: true },
                      { label: "Latest available", value: check.latestShortSha ?? "—", mono: true },
                      { label: "Commits ahead", value: String(pendingCount) },
                      { label: "Branch", value: check.repo.branch, mono: true },
                    ].map((s) => (
                      <div key={s.label} className="rounded-xl border border-[#E6EDF4] bg-white px-3 py-2.5">
                        <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">{s.label}</p>
                        <p className={cn("mt-0.5 truncate text-[13px] font-bold text-[#10234F]", s.mono && "font-mono")}>
                          {s.value}
                        </p>
                      </div>
                    ))}
                  </div>
                  <div>
                    <p className="mb-2 flex items-center gap-1.5 text-[12px] font-bold uppercase tracking-wide text-[#5A6B84]">
                      <Package className="h-3.5 w-3.5" aria-hidden /> Pending changes ({check.commits.length} shown, newest
                      first)
                    </p>
                    <div className={cn("max-h-72 space-y-2 overflow-y-auto pr-1", SCROLL)}>
                      {check.commits.map((c) => (
                        <CommitRow key={c.sha} commit={c} />
                      ))}
                    </div>
                  </div>
                  {canDeploy ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-3">
                        <button
                          type="button"
                          onClick={() => setConfirmOpen(true)}
                          disabled={jobActive || !reviewedSha}
                          className="flex h-11 items-center gap-2 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-6 text-[13.5px] font-bold text-white shadow-[0_6px_16px_rgba(0,196,180,0.35)] transition-all hover:shadow-[0_8px_20px_rgba(0,196,180,0.45)] disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <Rocket className="h-4 w-4" aria-hidden /> Deploy Update &amp; Restart Services
                        </button>
                        <p className="text-[11.5px] text-[#8A94A6]">
                          Deploys exactly <span className="font-mono font-semibold text-[#0D9488]">{reviewedSha?.slice(0, 7)}</span>{" "}
                          — the version you reviewed above.
                        </p>
                      </div>
                      {memoryHint}
                    </div>
                  ) : (
                    <NoteBanner tone="blue" icon={<ShieldAlert className="h-8 w-8 text-[#2388D8]" aria-hidden />}>
                      Reviewing updates is available to all administrators. Deploying requires the{" "}
                      <span className="font-mono">system.update</span> capability (superadmin / operations).
                    </NoteBanner>
                  )}
                </div>
              )
            ) : null}
          </div>
        </SectionCard>

        {/* -------------------- DEPLOYMENT HISTORY -------------------- */}
        <SectionCard
          icon={HistoryIcon}
          iconCls="text-[#3B82F6]"
          title="Deployment History"
          className="lg:row-span-2"
          actions={
            <Select
              value={historyLimit >= 9999 ? "all" : String(historyLimit)}
              onValueChange={(v) => setHistoryLimit(v === "all" ? 9999 : Number(v))}
            >
              <SelectTrigger
                className="h-9 w-[150px] rounded-full border-[#E2E8F0] bg-white text-[12px] font-semibold text-[#10234F] shadow-[0_2px_6px_rgba(20,50,100,0.08)]"
                aria-label="Number of records to display"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="6">Last 6 records</SelectItem>
                <SelectItem value="10">Last 10 records</SelectItem>
                <SelectItem value="25">Last 25 records</SelectItem>
                <SelectItem value="all">All records</SelectItem>
              </SelectContent>
            </Select>
          }
        >
          {history && history.entries.length > 0 ? (
            <HistoryTable entries={history.entries} limit={historyLimit} onOpen={setDetailEntry} />
          ) : (
            <div className="flex h-full min-h-[200px] items-center justify-center rounded-2xl border border-dashed border-[#C9DCEA] bg-[#F7FAFD] px-4 py-10 text-center">
              <div>
                <p className="text-[12.5px] text-[#5A6B84]">No deployments recorded yet — the first deploy will be listed here.</p>
                <p className="mt-1 text-[10.5px] font-semibold uppercase tracking-widest text-[#8A94A6]">
                  Environment · Commit · Status · Timestamp
                </p>
              </div>
            </div>
          )}
        </SectionCard>

        {/* --------------------- DEPLOYMENT STATUS --------------------- */}
        <SectionCard
          icon={Package}
          iconCls="text-[#10B981]"
          title="Deployment Status"
          actions={<ChevronRight className="h-4 w-4 text-[#8A94A6]" aria-hidden />}
        >
          {!services ? (
            <div className="h-[104px] animate-pulse rounded-2xl bg-[#F0F6FA]" />
          ) : productionHealthy && prodUnhealthy.length === 0 ? (
            <div className="relative overflow-hidden rounded-2xl bg-gradient-to-r from-[#E3F9EE] to-[#EAFBF4] p-5">
              <WaveLine className="absolute right-6 top-1/2 hidden h-10 w-44 -translate-y-1/2 opacity-70 sm:block" />
              <div className="relative flex items-center gap-3.5">
                <BigCheck />
                <div className="min-w-0">
                  <p className="text-[16px] font-bold text-[#10234F]">All Systems Operational</p>
                  <p className="mt-0.5 text-[12.5px] text-[#41556F]">Your platform is healthy and ready to serve.</p>
                </div>
                <span
                  className="ml-auto flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#22C55E]"
                  title="Verified healthy"
                >
                  <Check className="h-4 w-4 text-white" strokeWidth={3} aria-hidden />
                </span>
              </div>
            </div>
          ) : prodUnhealthy.length > 0 ? (
            <NoteBanner
              tone="red"
              icon={<XCircle className="h-8 w-8 text-[#EF4444]" aria-hidden />}
              title="Attention needed — a production service is unhealthy"
              action={
                <a
                  href="#nmf-services"
                  className="flex h-9 items-center gap-1.5 rounded-full border border-[#F5C6C6] bg-white px-4 text-[12px] font-semibold text-[#7A2E2E] hover:bg-red-50"
                >
                  View service details <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </a>
              }
            >
              <p>
                Affected: <span className="font-bold text-[#10234F]">{prodUnhealthy.map((s) => s.name).join(", ")}</span>.
              </p>
              <ul className="mt-1.5 space-y-1">
                {prodUnhealthy.map((s) => (
                  <li key={s.id} className="rounded-lg bg-white/70 px-3 py-1.5 text-[12px] text-[#5A6B84]">
                    <span className="font-semibold text-[#10234F]">{s.name}</span> · port {s.port} — {s.detail}
                  </li>
                ))}
              </ul>
            </NoteBanner>
          ) : (
            <NoteBanner
              tone="amber"
              icon={<Pause className="h-8 w-8 text-[#F59E0B]" aria-hidden />}
              title="Production paused — update preparation"
              action={
                <a
                  href="#nmf-services"
                  className="flex h-9 items-center gap-1.5 rounded-full border border-[#F3D9A4] bg-white px-4 text-[12px] font-semibold text-[#9A6A15] hover:bg-amber-50"
                >
                  View service details <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </a>
              }
            >
              Auxiliary services are deliberately paused for deployment headroom — they resume automatically when the
              deployment outcome is noted. The app on :3000 keeps serving.
            </NoteBanner>
          )}
        </SectionCard>
      </div>

      {/* ========================= DEPLOYMENT LOG ========================= */}
      {/* MFA-gated: the SERVER refuses to serve log lines without a live
          unlock grant (POST /api/admin/updates/logs/unlock). */}
      {logUnlocked ? (
        <section className={cn(CARD, "p-4 sm:p-5")}>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <LockOpen className="h-5 w-5 shrink-0 text-[#0D9488]" aria-hidden />
              <h2 className="truncate text-[17px] font-extrabold tracking-tight text-[#10234F]">Deployment Log</h2>
              {logCountdownMs != null && logCountdownMs > 0 ? (
                <span className="rounded-full bg-[#DDFBF4] px-2.5 py-1 text-[11px] font-bold text-[#0D9488]">
                  Locks in {fmtCountdown(logCountdownMs)}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={logJobId}
                onValueChange={(v) => {
                  setLogJobId(v);
                  void fetchLogs(v);
                }}
              >
                <SelectTrigger
                  className="h-9 w-[190px] rounded-full border-[#E2E8F0] bg-white text-[12px] font-semibold text-[#10234F] shadow-[0_2px_6px_rgba(20,50,100,0.08)]"
                  aria-label="Deployment to inspect"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="latest">Latest deployment</SelectItem>
                  {job && !history?.entries.some((h) => h.jobId === job.jobId) ? (
                    <SelectItem value={job.jobId}>
                      Active · {job.targetShortSha}
                    </SelectItem>
                  ) : null}
                  {history?.entries.map((h) => (
                    <SelectItem key={h.jobId} value={h.jobId}>
                      {h.targetShortSha} · {historyStatus(h.status).label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" aria-hidden />
                <Input
                  value={logSearch}
                  onChange={(e) => setLogSearch(e.target.value)}
                  placeholder="Search log lines…"
                  className="h-9 w-[170px] rounded-full pl-9 text-[12px]"
                  aria-label="Search deployment log lines"
                />
              </div>
              <button
                type="button"
                onClick={() => setLogErrorsOnly((v) => !v)}
                className={cn(
                  "flex h-9 items-center gap-1.5 rounded-full border px-3.5 text-[11.5px] font-semibold transition-colors",
                  logErrorsOnly
                    ? "border-[#F5C6C6] bg-[#FDEBEB] text-[#7A2E2E]"
                    : "border-[#E2E8F0] bg-white text-[#5A6B84] hover:bg-[#F7FAFD]"
                )}
                aria-pressed={logErrorsOnly}
              >
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                Errors only
              </button>
              <Button
                size="sm"
                variant="outline"
                className="h-9 rounded-full border-[#DCEAF3] bg-white px-3.5 text-[11.5px] text-[#5A6B84] hover:bg-[#F7FAFD]"
                disabled={!logData?.lines?.length}
                onClick={() => void copyToClipboard((logData?.lines ?? []).join("\n"), "Deployment log")}
              >
                <Copy className="h-3.5 w-3.5" aria-hidden /> Copy
              </Button>
              <button
                type="button"
                onClick={() => void fetchLogs(logJobId)}
                disabled={logLoading}
                className="flex h-9 items-center gap-1.5 rounded-full border border-[#E2E8F0] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] transition-colors hover:bg-[#F7FAFD] disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", logLoading && "animate-spin")} aria-hidden /> Refresh
              </button>
              <button
                type="button"
                onClick={() => void lockLog()}
                className="flex h-9 items-center gap-1.5 rounded-full border border-[#E2E8F0] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] transition-colors hover:bg-[#F7FAFD]"
              >
                <LockKeyhole className="h-3.5 w-3.5" aria-hidden /> Lock
              </button>
            </div>
          </div>

          <div className="mt-4">
            {logLoading && !logData ? (
              <div className="h-48 animate-pulse rounded-2xl bg-[#F0F6FA]" />
            ) : logData && logData.lines.length > 0 ? (
              <>
                <pre
                  className={cn(
                    "max-h-80 overflow-y-auto whitespace-pre-wrap break-all rounded-2xl bg-[#0F2440] p-4 font-mono text-[11.5px] leading-relaxed text-[#BFE7FA]",
                    SCROLL
                  )}
                  aria-label="Sanitized deployment log"
                >
                  {filteredLogLines.length > 0 ? filteredLogLines.join("\n") : "No lines match the current filter."}
                </pre>
                <p className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8A94A6]">
                  <span>
                    Job <span className="font-mono">{logData.jobId}</span> · {filteredLogLines.length}/{logData.lines.length} lines
                  </span>
                  {logData.truncated ? <span>Log truncated — newest 1000 lines shown.</span> : null}
                </p>
              </>
            ) : (
              <div className="flex h-48 items-center justify-center rounded-2xl border border-dashed border-[#C9DCEA] bg-[#F7FAFD] px-4 text-center">
                <p className="text-[12.5px] text-[#5A6B84]">
                  No deployment log for this job yet — run a deployment to populate this section.
                </p>
              </div>
            )}
          </div>
        </section>
      ) : (
        <section className="relative overflow-hidden rounded-[20px] border border-[#E2EEF5] bg-gradient-to-r from-[#E6F6FB] via-[#D3ECF7] to-[#BFE4F2] p-5 sm:p-7">
          {/* decorative translucent waves */}
          <svg
            aria-hidden
            className="pointer-events-none absolute inset-0 h-full w-full"
            preserveAspectRatio="none"
            viewBox="0 0 800 200"
            focusable="false"
          >
            <path d="M0 130 C 150 90, 300 170, 450 120 S 750 70, 800 110 V 200 H 0 Z" fill="rgba(255,255,255,0.30)" />
            <path d="M0 160 C 180 120, 360 190, 540 140 S 780 100, 800 140 V 200 H 0 Z" fill="rgba(255,255,255,0.22)" />
            <circle cx="700" cy="36" r="90" fill="rgba(255,255,255,0.18)" />
            <circle cx="90" cy="180" r="70" fill="rgba(255,255,255,0.14)" />
          </svg>
          <div className="relative flex flex-wrap items-center justify-between gap-5">
            <div className="flex min-w-0 items-center gap-4">
              <div className="relative shrink-0">
                <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-white/75 shadow-[0_2px_10px_rgba(20,50,100,0.10)] backdrop-blur">
                  <FileText className="h-7 w-7 text-[#2388D8]" aria-hidden />
                </div>
                <span className="absolute -bottom-1.5 -right-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-[#00C4B4] shadow">
                  <Clock className="h-3.5 w-3.5 text-white" aria-hidden />
                </span>
              </div>
              <div className="min-w-0">
                <h2 className="text-[18px] font-extrabold tracking-tight text-[#10234F]">Deployment Log</h2>
                <p className="mt-0.5 text-[13px] text-[#5A6B84]">
                  View detailed deployment events, logs and system activities.
                </p>
              </div>
            </div>
            <div className="flex flex-col items-start gap-2 sm:items-end">
              <p className="flex items-center gap-1.5 text-[12.5px] font-semibold text-[#10234F]">
                <ShieldCheck className="h-4 w-4 text-[#2388D8]" aria-hidden /> Admin MFA Required
              </p>
              <button
                type="button"
                onClick={() => setUnlockOpen(true)}
                className="flex h-10 items-center gap-2 rounded-full bg-white pl-5 pr-4 text-[13px] font-bold text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.12)] transition-shadow hover:shadow-[0_4px_12px_rgba(20,50,100,0.18)]"
              >
                Unlock with MFA
                <ArrowRight className="h-4 w-4 text-[#2388D8]" aria-hidden />
              </button>
            </div>
          </div>
        </section>
      )}

      {/* ============================ DIALOGS ============================ */}

      {/* Deploy confirmation — exact reviewed SHA, services, downtime, rollback. */}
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
          If health checks fail after the switch, the previous release is restored automatically and re-verified — you will see
          the result either way.
        </p>
        {check?.safeMode ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-800">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            SAFE-MODE DRILL: the release is built for real, but activation and service restarts are simulated — the currently
            running services are not touched.
          </p>
        ) : (
          <p className="flex items-start gap-2 rounded-lg border border-[#A7F3D0] bg-[#D1FAE5]/70 px-3 py-2.5 text-xs text-[#047857]">
            <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
            LIVE PIPELINE: activating this commit will switch the production release and RESTART production services for
            real. If health checks fail, the previous release is restored automatically.
          </p>
        )}
      </ConfirmDialog>

      {/* Stop dev server — reason REQUIRED and recorded with the hold. */}
      <ConfirmDialog
        open={stopOpen}
        onOpenChange={(o) => !stopping && setStopOpen(o)}
        title="Turn OFF the development server?"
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
          <p
            id="dev-stop-reason-hint"
            className={`text-[11px] ${stopReason.trim().length < 8 ? "text-red-600 dark:text-red-400" : "text-muted-foreground"}`}
          >
            {stopReason.trim().length < 8
              ? "Provide a reason of at least 8 characters — the system acknowledges why the dev server was stopped."
              : `${stopReason.trim().length}/500 characters`}
          </p>
        </div>
      </ConfirmDialog>

      {/* Resume dev server — releases the hold; supervisor restarts :3002. */}
      <ConfirmDialog
        open={resumeOpen}
        onOpenChange={(o) => !resuming && setResumeOpen(o)}
        title="Turn ON the development server?"
        description="This releases the hold. The supervisor restarts the dev server on :3002 within ~10–30 seconds (including warmup). Note: if a deployment is still running, restarting now reduces its build headroom."
        confirmLabel={resuming ? "Releasing…" : "Release hold & restart"}
        loading={resuming}
        onConfirm={() => void resumeDevServer()}
      />

      {/* Pause pausable services — reason REQUIRED, recorded with the holds. */}
      <ConfirmDialog
        open={pauseTarget != null}
        onOpenChange={(o) => {
          if (!o && !pausing) setPauseTarget(null);
        }}
        title={
          pauseTarget === "all"
            ? "Pause all pausable services?"
            : `Turn OFF the ${pauseTarget === "chat" ? "chat hub" : "scheduler"}?`
        }
        description="They are stopped forcibly (SIGTERM, then SIGKILL) with a hold that every heal path honors — nothing restarts them until a deployment's outcome is noted, or you resume manually. This frees memory headroom for the release build. The Production App Server is never paused."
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
                Cron ticks (expiry sweeps, refunds, webhook retries) pause while held and catch up after resume (~30 MB
                freed).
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
          {viaDevServer && pauseTarget === "all" ? (
            <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3 py-2.5 text-xs text-amber-800">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
              You are viewing this console through the dev server (:3002) — this page will go offline while it is paused and
              return when the services resume. The production app (:3000) keeps serving customers throughout.
            </p>
          ) : null}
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
            : `Turn ON the ${resumeTarget === "chat" ? "chat hub" : "scheduler"}?`
        }
        description="This releases the hold(s) and starts the services immediately — the chat hub and scheduler come back within seconds; the dev server takes ~10–30 seconds (including warmup). If a deployment is still running, restarting now reduces its build headroom."
        confirmLabel={resumingId ? "Resuming…" : "Release hold & restart"}
        loading={!!resumingId}
        onConfirm={() => {
          if (resumeTarget) void resumeServices(resumeTarget);
        }}
      />

      {/* Deployment history — record detail. */}
      <Dialog open={!!detailEntry} onOpenChange={(o) => !o && setDetailEntry(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Deployment details</DialogTitle>
            <DialogDescription>
              Recorded deployment {detailEntry?.targetShortSha} — click a history row anytime to reopen this view.
            </DialogDescription>
          </DialogHeader>
          {detailEntry ? (
            <div className="grid grid-cols-1 gap-2.5 text-[12.5px] sm:grid-cols-2">
              {[
                { label: "Environment", value: `Production${detailEntry.safeMode ? " (drill)" : ""}` },
                { label: "Duration", value: fmtDuration(detailEntry.durationMs) },
                { label: "Started", value: fmtDT(detailEntry.startedAt) },
                { label: "Completed", value: fmtDT(detailEntry.completedAt) },
                { label: "Target commit", value: detailEntry.targetSha, mono: true },
                { label: "Previous commit", value: detailEntry.previousSha ?? "—", mono: true },
                { label: "Installed commit", value: detailEntry.installedSha ?? "—", mono: true },
                { label: "Commits included", value: String(detailEntry.commitCount) },
                { label: "Rollback", value: detailEntry.rollbackStatus + (detailEntry.restoredSha ? ` → ${detailEntry.restoredSha.slice(0, 7)}` : "") },
                { label: "Acknowledged", value: detailEntry.acknowledgedAt ? fmtDT(detailEntry.acknowledgedAt) : "No" },
              ].map((f) => (
                <div key={f.label} className="rounded-xl border border-[#E6EDF4] bg-white px-3 py-2">
                  <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">{f.label}</p>
                  <p className={cn("mt-0.5 break-all font-semibold text-[#10234F]", f.mono && "font-mono text-[11.5px]")}>
                    {f.value}
                  </p>
                </div>
              ))}
              <div className="rounded-xl border border-[#E6EDF4] bg-white px-3 py-2 sm:col-span-2">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Status</p>
                <div className="mt-1 flex flex-wrap items-center gap-2">
                  <StatusPill tone={historyStatus(detailEntry.status).tone}>{historyStatus(detailEntry.status).label}</StatusPill>
                  {detailEntry.safeMode ? <StatusPill tone="amber">SAFE-MODE DRILL</StatusPill> : null}
                </div>
                {detailEntry.failureStage || detailEntry.failureReason ? (
                  <p className="mt-2 rounded-lg bg-[#FDF4E3] px-3 py-2 text-[12px] text-[#9A6A15]">
                    Failed at <span className="font-semibold capitalize">{detailEntry.failureStage?.replace(/_/g, " ") ?? "—"}</span>
                    {detailEntry.failureReason ? ` — ${detailEntry.failureReason}` : ""}
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setDetailEntry(null)}>
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Pipeline LIVE — password + MFA re-auth (server-enforced at
          /api/admin/updates/mode). Mirrors the log-unlock gate: uniform
          password failure, live TOTP step burned on success. */}
      <Dialog
        open={modeOpen}
        onOpenChange={(o) => {
          if (!modeBusy) setModeOpen(o);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-[#F59E0B]" aria-hidden /> Switch pipeline to LIVE
            </DialogTitle>
            <DialogDescription>
              Enter your current password and an authenticator code to authorize live deployments. The same code cannot be
              reused.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-[12px] leading-relaxed text-amber-800">
            <p className="font-bold">What changes in LIVE mode:</p>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              <li>Deployments activate the new release and <span className="font-semibold">restart production services for real</span>.</li>
              <li>The production preview (:3000) will briefly go down and come back on the new release.</li>
              <li>If health checks fail afterwards, the previous release is restored automatically (rollback).</li>
            </ul>
          </div>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="uc-mode-password" className="text-xs text-muted-foreground">
                Current password
              </Label>
              <Input
                id="uc-mode-password"
                type="password"
                autoComplete="current-password"
                value={modePassword}
                onChange={(e) => setModePassword(e.target.value)}
                disabled={modeBusy}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="uc-mode-code" className="text-xs text-muted-foreground">
                Authenticator code
              </Label>
              <Input
                id="uc-mode-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="123 456"
                value={modeCode}
                onChange={(e) => setModeCode(e.target.value.replace(/[^\d]/g, ""))}
                disabled={modeBusy}
                className="font-mono tracking-[0.25em]"
              />
            </div>
            {modeError ? (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300" role="alert">
                {modeError}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setModeOpen(false)} disabled={modeBusy}>
              Cancel
            </Button>
            <Button
              className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
              onClick={() => void applyPipelineMode("live")}
              disabled={modeBusy || !modePassword || modeCode.trim().length < 6}
            >
              {modeBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Zap className="h-4 w-4" aria-hidden />}
              Go Live
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Back to drill — safe de-escalation (session + cap, no re-auth). */}
      <ConfirmDialog
        open={drillOpen}
        onOpenChange={(o) => {
          if (!modeBusy) setDrillOpen(o);
        }}
        title="Return to drill mode?"
        description="New deployments will build for real but simulate activation and service restarts again. Currently running services are not touched by this switch."
        confirmLabel={modeBusy ? "Switching…" : "Back to drill"}
        loading={modeBusy}
        onConfirm={() => void applyPipelineMode("drill")}
      />

      {/* MFA unlock — deployment log. */}
      <Dialog
        open={unlockOpen}
        onOpenChange={(o) => {
          if (!unlocking) setUnlockOpen(o);
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-[#2388D8]" aria-hidden /> Verify with MFA
            </DialogTitle>
            <DialogDescription>
              Enter your current password and an authenticator code to unlock the deployment log for 15 minutes. The same
              code cannot be reused.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="uc-log-password" className="text-xs text-muted-foreground">
                Current password
              </Label>
              <Input
                id="uc-log-password"
                type="password"
                autoComplete="current-password"
                value={unlockPassword}
                onChange={(e) => setUnlockPassword(e.target.value)}
                disabled={unlocking}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="uc-log-code" className="text-xs text-muted-foreground">
                Authenticator code
              </Label>
              <Input
                id="uc-log-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                placeholder="123 456"
                value={unlockCode}
                onChange={(e) => setUnlockCode(e.target.value.replace(/[^\d]/g, ""))}
                disabled={unlocking}
                className="font-mono tracking-[0.25em]"
              />
            </div>
            {unlockError ? (
              <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300" role="alert">
                {unlockError}
              </p>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setUnlockOpen(false)} disabled={unlocking}>
              Cancel
            </Button>
            <Button
              className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
              onClick={() => void unlockLog()}
              disabled={unlocking || !unlockPassword || unlockCode.trim().length < 6}
            >
              {unlocking ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <LockKeyhole className="h-4 w-4" aria-hidden />}
              Unlock
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

            </>
          )}
    </div>
  );
}
