"use client";

// ============================================================================
// ADMIN PLATFORM FEES — the unified fee console (2026-12-11 consolidation).
// ----------------------------------------------------------------------------
// Replaces the former "Platform Pricing" + "Commission (Legacy)" tabs with a
// single authoritative surface in the Update Center design language:
//   1. Fee Structure      — progressive stages, live examples, calculator,
//                           versioned config history + MFA-gated activation
//   2. Campaigns          — RM1 Days fee-cap campaigns + fee holidays
//   3. PSP Fees           — provider cost estimates (pass-through, never revenue)
//   4. Reports & Exports  — ledger-truth analytics + frozen CSV snapshots
//   5. Legacy & Audit     — read-only rollback chain, settlement policy, tools
//
// The progressive PlatformFeeConfig engine is the SINGLE source of truth for
// every fee on the platform (checkout → payment → settlement all read the
// frozen per-order snapshots it produces). The legacy percent/fixed chain
// remains wired ONLY as a rollback fallback — it prices new orders
// exclusively while NO config is active — and its historical records,
// settings and overrides are preserved untouched for audit.
// ============================================================================

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Archive,
  BadgeCheck,
  Banknote,
  BarChart3,
  Calculator,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  Download,
  FileSpreadsheet,
  FlaskConical,
  History,
  Info,
  Layers,
  Loader2,
  LockKeyhole,
  Percent,
  Pencil,
  Plus,
  RefreshCw,
  ScrollText,
  ShieldAlert,
  Sliders,
  Sparkles,
  Trash2,
  Webhook,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatMinor, toMinor, formatBps, percentStrToBps, formatPermille } from "@/lib/money";
import {
  rawProgressiveFeeMinor,
  stagePartsExact,
  effectiveFeeBps,
  type FeeStage,
} from "@/lib/platform-fee-pure";
import { authHeaders } from "@/lib/session-client";
import { apiUrl } from "@/lib/config/runtime-config";
import { cn } from "@/lib/utils";
import { apiSend, useApi, useDebounced } from "./use-api";
import { ConfirmDialog, EmptyState, ErrorState, Money, fmtDT } from "./ui-bits";
import type { AdminNav } from "./nav";
import { FeeHolidaysView, OverridesView } from "./finance";
import { SimulatorView } from "./commission";
import type {
  CommissionAnalyticsData,
  CommissionSettingsData,
  CommissionSettingsPutBody,
  CommissionSettingsPutData,
  ExportCreateBody,
  ExportCreateData,
  ExportsData,
  SimulateBody,
  SimulateData,
} from "@/lib/types/api-contract";

/* ------------------------------------------------------------------ types */

type FeeConfigRow = {
  id: string; version: number; name: string; stages: FeeStage[]; minFeeMinor: number;
  isActive: boolean; effectiveFrom: string; effectiveTo: string | null; createdByEmail: string | null; note: string | null; createdAt: string;
};
type FeeConfigsData = { configs: FeeConfigRow[]; ordersByVersion: { version: number | null; orderCount: number }[] };

/** One per-version change-log entry (POST /api/admin/fee-configs/[id]/log —
 *  unlocked only after password + MFA). `relation` marks the audit row's
 *  side: "self" = the row is this version's own mutation; "counterparty" = an
 *  activation row where another version's activation retired (or activated)
 *  this one. */
type FeeConfigLogEntry = {
  id: string; adminEmail: string; action: string; relation: "self" | "counterparty";
  before: unknown; after: unknown; createdAt: string;
};
type FeeConfigLogData = { version: number; name: string; entries: FeeConfigLogEntry[] };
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

/** Flexible view over the simulator trace — shape depends on pricing mode. */
type SimTrace = Partial<{
  rule_source: string; source_id: string; holiday_id: string;
  percent: number; base: number; percent_part: number; fixed_fee_allocated: number;
  discount_allocated: number; shipping_allocated: number;
  affiliate_rate_bps: number; affiliate_base: number; affiliate_pool: number; flags: string[];
  pricing_mode: string; fee_config_version: number; order_eligible_base: number;
  order_fee_minor: number; standard_fee_minor: number; min_fee_minor: number; min_fee_applied: boolean;
  effective_bps: number; effective_permille: number;
  effective_percent: number;
  campaign_name: string | null; campaign_savings_minor: number;
}>;
const asTrace = (t: SimulateData["trace"] | undefined): SimTrace => (t ?? {}) as SimTrace;

/* --------------------------------------------------- design primitives */
/* (verbatim lift of the Update Center SaaS design language — 2026-12-10) */

const CARD = "rounded-[20px] border border-[#DCEAF3] bg-white shadow-[0_4px_18px_rgba(25,60,120,0.06)]";
const SCROLL = "[scrollbar-width:thin] [scrollbar-color:rgba(20,120,140,0.35)_transparent] [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#48D9D0]/50";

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
  icon: React.ComponentType<{ className?: string }>;
  iconCls?: string;
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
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

function StatusPill({ tone, children }: { tone: "green" | "amber" | "red" | "blue" | "slate"; children: React.ReactNode }) {
  const map = {
    green: "bg-[#22C55E]",
    amber: "bg-[#F59E0B]",
    red: "bg-[#EF4444]",
    blue: "bg-[#2388D8]",
    slate: "bg-slate-400",
  };
  return (
    <span className={cn("inline-flex items-center rounded-md px-2 py-1 text-[10px] font-extrabold uppercase tracking-wide text-white", map[tone])}>
      {children}
    </span>
  );
}

const BANNER_SKINS = {
  green: "border-[#A7E8C4] bg-gradient-to-r from-[#E3F9EE] to-[#EAFBF4]",
  blue: "border-[#BBDFF5] bg-gradient-to-r from-[#E6F4FC] to-[#EEF8FD]",
  amber: "border-[#F3D9A4] bg-gradient-to-r from-[#FDF4E3] to-[#FEF9F0]",
  red: "border-[#F5C6C6] bg-gradient-to-r from-[#FDEBEB] to-[#FEF2F2]",
} as const;

function SoftBanner({
  tone,
  icon: Icon,
  title,
  children,
  action,
}: {
  tone: keyof typeof BANNER_SKINS;
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-start gap-3 rounded-2xl border p-4", BANNER_SKINS[tone])}>
      <Icon className="mt-0.5 h-5 w-5 shrink-0 text-[#10234F]" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-[14.5px] font-bold text-[#10234F]">{title}</p>
        {children ? <div className="mt-1 text-[12.5px] leading-relaxed text-[#41556F]">{children}</div> : null}
      </div>
      {action}
    </div>
  );
}

/** NOMOFEE logomark — abstract rounded "n" arcs with two dots (teal→green). */
function NomofeeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 44 44" className={className} aria-hidden focusable="false">
      <defs>
        <linearGradient id="pf-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#14B8A6" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <path d="M11 34V19a11 11 0 0 1 22 0v15" fill="none" stroke="url(#pf-logo-g)" strokeWidth="6.5" strokeLinecap="round" />
      <circle cx="17" cy="39.5" r="2.1" fill="#14B8A6" />
      <circle cx="24" cy="39.5" r="2.1" fill="#84CC16" />
    </svg>
  );
}

function MiniStat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "teal" | "amber" | "slate" }) {
  return (
    <div className="rounded-xl border border-[#E6EDF4] bg-white px-3 py-2.5">
      <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">{label}</p>
      <p className={cn(
        "mt-1 text-[15px] font-bold tabular-nums text-[#10234F] sm:text-[17px]",
        tone === "teal" && "text-[#0D9488]",
        tone === "amber" && "text-[#B45309]"
      )}>{value}</p>
      {sub ? <p className="mt-0.5 text-[11px] text-[#8A94A6]">{sub}</p> : null}
    </div>
  );
}

/** Loading skeleton block sized to the section it stands in for. */
function Skeleton({ className }: { className?: string }) {
  return <div className={cn("animate-pulse rounded-2xl bg-[#F0F6FA]", className)} />;
}

/** Error banner with retry (Update Center ErrorBanner pattern). */
function ErrorBanner({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#F5C6C6] bg-gradient-to-r from-[#FDEBEB] to-[#FEF2F2] px-4 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <ShieldAlert className="h-5 w-5 shrink-0 text-[#EF4444]" aria-hidden />
        <p className="min-w-0 truncate text-[13px] font-semibold text-[#7A2E2E]">{message}</p>
      </div>
      <Button size="sm" variant="outline" className="rounded-full" onClick={onRetry}>Retry</Button>
    </div>
  );
}

/* --------------------------------------------------------------- helpers */

const rm = (minor: number): string => `RM${(minor / 100).toFixed(0)}`;
const rm2 = (minor: number): string => `RM${(minor / 100).toFixed(2)}`;

function stagePhrase(stages: FeeStage[]): string {
  return stages
    .map((s, i) => {
      if (i === 0) return `${formatBps(s.bps)} ≤ ${rm(s.uptoMinor ?? 0)}`;
      if (s.uptoMinor == null) return `${formatBps(s.bps)} above`;
      return `${formatBps(s.bps)} ≤ ${rm(s.uptoMinor ?? 0)}`;
    })
    .join(" · ");
}

/** User-typed percent string → integer bps with a friendly error. */
function requireBps(label: string, input: string): number {
  const bps = percentStrToBps(input);
  if (bps == null) throw new Error(`${label}: "${input}" is not a valid percent with at most 2 decimals (e.g. 2 or 0.75)`);
  return bps;
}

/** Integer bps → editable percent string (200 → "2", 75 → "0.75"). */
function bpsToPercentInput(bps: number): string {
  return (bps / 100).toFixed(2).replace(/\.?0+$/, "");
}

/* ------------------------------------------------------------------ */
/* Shared password + MFA re-auth block — the same fields every fee      */
/* version action requires server-side (activate / amend / remove / log */
/* view). One component so the four dialogs stay visually identical.   */
/* ------------------------------------------------------------------ */
function ReAuthFields({
  idPrefix,
  password,
  onPassword,
  code,
  onCode,
  busy,
  error,
}: {
  idPrefix: string;
  password: string;
  onPassword: (v: string) => void;
  code: string;
  onCode: (v: string) => void;
  busy: boolean;
  error: string | null;
}) {
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-password`} className="text-xs text-muted-foreground">Current password</Label>
        <Input
          id={`${idPrefix}-password`}
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => onPassword(e.target.value)}
          disabled={busy}
        />
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-code`} className="text-xs text-muted-foreground">Authenticator code</Label>
        <Input
          id={`${idPrefix}-code`}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          placeholder="123 456"
          value={code}
          onChange={(e) => onCode(e.target.value.replace(/[^\d]/g, ""))}
          disabled={busy}
          className="font-mono tracking-[0.25em]"
        />
      </div>
      {error ? (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300" role="alert">{error}</p>
      ) : null}
      <p className="text-[11px] leading-relaxed text-muted-foreground">
        The same code cannot be reused — each action burns one live authenticator time-step.
      </p>
    </div>
  );
}

/** Range descriptors for stage i, derived from the cumulative bounds. */
function stageRange(stages: FeeStage[], i: number): { label: string; sub: string } {
  const prev = i === 0 ? 0 : stages[i - 1].uptoMinor ?? 0;
  const bound = stages[i].uptoMinor;
  if (i === 0) {
    return { label: `First ${rm(bound ?? 0)}`, sub: `Charged on the portion of the order from RM0 to ${rm(bound ?? 0)}` };
  }
  if (bound == null) {
    return { label: `Above ${rm(prev)}`, sub: `Charged on everything beyond ${rm(prev)} — open-ended` };
  }
  return { label: `${rm(prev + 1)} – ${rm(bound)}`, sub: `Next ${rm(bound - prev)} band` };
}

/* =================================================================== */
/* TAB 1 — FEE STRUCTURE                                               */
/* =================================================================== */

function StructureTab({
  configsData,
  configsError,
  configsLoading,
  refetchConfigs,
  activeConfig,
}: {
  configsData: FeeConfigsData | null;
  configsError: string | null;
  configsLoading: boolean;
  refetchConfigs: () => void;
  activeConfig: FeeConfigRow | null;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [form, setForm] = useState({
    name: "Launch progressive pricing",
    s1Percent: "2", s1Upto: "100",
    s2Percent: "1", s2Upto: "500",
    s3Percent: "0.75",
    minFee: "1.00",
    note: "",
  });

  // Activate flow — full re-auth (password + live TOTP), enforced server-side
  // at /api/admin/fee-configs/[id]/activate since the 2026-12-11 consolidation.
  const [activateTarget, setActivateTarget] = useState<FeeConfigRow | null>(null);
  const [actPassword, setActPassword] = useState("");
  const [actCode, setActCode] = useState("");
  const [actBusy, setActBusy] = useState(false);
  const [actError, setActError] = useState<string | null>(null);

  // Amend flow (2026-12-25) — PATCH /[id] with the same full re-auth. A
  // version that has priced orders has its fee mathematics frozen (only
  // name/note remain editable); a never-priced draft is fully amendable so
  // admins no longer mint a new version for every amendment.
  const [editTarget, setEditTarget] = useState<FeeConfigRow | null>(null);
  const [editPassword, setEditPassword] = useState("");
  const [editCode, setEditCode] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editForm, setEditForm] = useState({
    name: "", note: "",
    s1Percent: "", s1Upto: "", s2Percent: "", s2Upto: "", s3Percent: "", minFee: "",
  });

  // Remove flow — DELETE /[id], same re-auth. Only never-active, never-priced
  // drafts can be removed (the server refuses otherwise with 409).
  const [removeTarget, setRemoveTarget] = useState<FeeConfigRow | null>(null);
  const [removePassword, setRemovePassword] = useState("");
  const [removeCode, setRemoveCode] = useState("");
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);

  // Change-log flow — POST /[id]/log, unlocked by the same re-auth; the
  // entries render only after a successful verification.
  const [logTarget, setLogTarget] = useState<FeeConfigRow | null>(null);
  const [logPassword, setLogPassword] = useState("");
  const [logCode, setLogCode] = useState("");
  const [logBusy, setLogBusy] = useState(false);
  const [logError, setLogError] = useState<string | null>(null);
  const [logEntries, setLogEntries] = useState<FeeConfigLogEntry[] | null>(null);

  const ordersBy = useMemo(
    () => new Map((configsData?.ordersByVersion ?? []).map((v) => [v.version, v.orderCount])),
    [configsData]
  );

  /** Orders priced under a version — the immutability oracle. */
  const pricedCount = (c: FeeConfigRow): number => ordersBy.get(c.version) ?? 0;
  const stagesLocked = (c: FeeConfigRow): boolean => pricedCount(c) > 0;

  const create = async () => {
    setCreateBusy(true);
    try {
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
      setCreateOpen(false);
      refetchConfigs();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed to create config");
    } finally {
      setCreateBusy(false);
    }
  };

  const activate = async () => {
    if (!activateTarget) return;
    setActBusy(true);
    setActError(null);
    try {
      await apiSend(`/api/admin/fee-configs/${activateTarget.id}/activate`, "POST", {
        password: actPassword,
        code: actCode.trim(),
      });
      toast.success(`Fee config v${activateTarget.version} activated`, {
        description: "New orders are priced under this version from the next checkout. Historical orders keep their frozen snapshots.",
      });
      setActivateTarget(null);
      setActPassword("");
      setActCode("");
      refetchConfigs();
    } catch (e) {
      setActError(e instanceof Error ? e.message : "Activation failed");
    } finally {
      setActBusy(false);
    }
  };

  /** Open the amend dialog prefilled from the row (percent strings from bps). */
  const openEdit = (c: FeeConfigRow) => {
    const s = c.stages;
    setEditForm({
      name: c.name,
      note: c.note ?? "",
      s1Percent: s[0] ? bpsToPercentInput(s[0].bps) : "",
      s1Upto: s[0]?.uptoMinor != null ? String(s[0].uptoMinor / 100) : "",
      s2Percent: s[1] ? bpsToPercentInput(s[1].bps) : "",
      s2Upto: s[1]?.uptoMinor != null ? String(s[1].uptoMinor / 100) : "",
      s3Percent: s[2] ? bpsToPercentInput(s[2].bps) : "",
      minFee: (c.minFeeMinor / 100).toFixed(2),
    });
    setEditPassword("");
    setEditCode("");
    setEditError(null);
    setEditTarget(c);
  };

  const submitEdit = async () => {
    if (!editTarget) return;
    setEditBusy(true);
    setEditError(null);
    try {
      const locked = stagesLocked(editTarget);
      const body: Record<string, unknown> = {
        password: editPassword,
        code: editCode.trim(),
        name: editForm.name.trim() || editTarget.name,
        note: editForm.note.trim() || null,
      };
      if (!locked) {
        const stages: FeeStage[] = [
          { uptoMinor: toMinor(editForm.s1Upto), bps: requireBps("Stage 1 rate", editForm.s1Percent) },
          { uptoMinor: toMinor(editForm.s2Upto), bps: requireBps("Stage 2 rate", editForm.s2Percent) },
          { uptoMinor: null, bps: requireBps("Stage 3 rate", editForm.s3Percent) },
        ];
        body.stages = stages;
        body.minFeeMinor = toMinor(editForm.minFee);
      }
      await apiSend(`/api/admin/fee-configs/${editTarget.id}`, "PATCH", body);
      toast.success(`Fee config v${editTarget.version} amended`, {
        description: locked
          ? "Display name and note updated — the fee mathematics is frozen history."
          : editTarget.isActive
            ? "The live fee mathematics changed for new orders immediately; orders already priced keep their frozen snapshots."
            : "Draft amended in place — no new version minted.",
      });
      setEditTarget(null);
      setEditPassword("");
      setEditCode("");
      refetchConfigs();
    } catch (e) {
      setEditError(e instanceof Error ? e.message : "Amendment failed");
    } finally {
      setEditBusy(false);
    }
  };

  const submitRemove = async () => {
    if (!removeTarget) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await apiSend(`/api/admin/fee-configs/${removeTarget.id}`, "DELETE", {
        password: removePassword,
        code: removeCode.trim(),
      });
      toast.success(`Fee config v${removeTarget.version} removed`, {
        description: "The draft never priced an order, so nothing references it. The version number is never reused.",
      });
      setRemoveTarget(null);
      setRemovePassword("");
      setRemoveCode("");
      refetchConfigs();
    } catch (e) {
      setRemoveError(e instanceof Error ? e.message : "Removal failed");
    } finally {
      setRemoveBusy(false);
    }
  };

  /** Unlock the change log — POST with credentials, entries then render. */
  const submitLog = async () => {
    if (!logTarget) return;
    setLogBusy(true);
    setLogError(null);
    try {
      const res = await apiSend<FeeConfigLogData>(`/api/admin/fee-configs/${logTarget.id}/log`, "POST", {
        password: logPassword,
        code: logCode.trim(),
      });
      setLogEntries(res?.entries ?? []);
      setLogPassword("");
      setLogCode("");
    } catch (e) {
      setLogError(e instanceof Error ? e.message : "Could not unlock the change log");
    } finally {
      setLogBusy(false);
    }
  };

  const stages = activeConfig?.stages ?? [];
  const minFeeMinor = activeConfig?.minFeeMinor ?? 100;

  // Fee examples computed from the LIVE config through the same pure engine
  // the checkout uses (platform-fee-pure) — never hardcoded numbers.
  const examples = useMemo(() => {
    if (stages.length === 0) return [];
    return [2000, 5000, 10000, 20000, 35000, 50000, 60000].map((subtotal) => {
      const raw = rawProgressiveFeeMinor(subtotal, stages);
      const fee = Math.max(minFeeMinor, raw);
      return { subtotal, raw, fee, minApplied: raw < minFeeMinor, effBps: effectiveFeeBps(fee, subtotal) };
    });
  }, [stages, minFeeMinor]);

  const segmentColors = ["bg-[#00C4B4]", "bg-[#0891B2]", "bg-[#93C5FD]"];
  const segmentWidths = ["w-[30%]", "w-[42%]", "w-[28%]"];

  return (
    <div className="space-y-5">
      {/* Active configuration status */}
      {activeConfig ? (
        <SoftBanner tone="green" icon={CheckCircle2} title={`Progressive pricing is live — v${activeConfig.version} · ${activeConfig.name}`}
          action={<StatusPill tone="green">Authoritative</StatusPill>}>
          {stagePhrase(activeConfig.stages)} · minimum {rm2(activeConfig.minFeeMinor)} per seller order ·
          effective since {fmtDT(activeConfig.effectiveFrom)} · by {activeConfig.createdByEmail ?? "—"}.
          Every new order is priced under this version and keeps its frozen snapshot forever.
        </SoftBanner>
      ) : (
        <SoftBanner tone="amber" icon={ShieldAlert} title="No progressive config is active — the LEGACY commission chain is pricing new orders"
          action={<StatusPill tone="amber">Legacy fallback</StatusPill>}>
          The legacy percent/fixed chain (see the Legacy &amp; Audit tab) applies to new orders until a progressive
          version is created and activated. Historical orders are never recomputed.
        </SoftBanner>
      )}

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)]">
        {/* ------------------------------ left column ------------------------------ */}
        <div className="space-y-5">
          <SectionCard icon={Layers} iconCls="text-[#10B981]" title="Pricing stages" id="nmf-structure"
            actions={activeConfig ? <StatusPill tone="blue">v{activeConfig.version}</StatusPill> : null}>
            {stages.length === 0 ? (
              <EmptyState title="No active stages" hint="Create and activate a progressive config to define the platform's fee stages." />
            ) : (
              <div className="space-y-4">
                {/* decorative tier band */}
                <div aria-hidden className="flex h-9 w-full overflow-hidden rounded-full border border-[#DCEAF3]">
                  {stages.map((s, i) => (
                    <div key={i} className={cn("flex items-center justify-center", segmentColors[i % 3], segmentWidths[i % 3])}>
                      <span className="text-[11px] font-extrabold tracking-wide text-white drop-shadow-sm">{formatBps(s.bps)}</span>
                    </div>
                  ))}
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  {stages.map((s, i) => {
                    const range = stageRange(stages, i);
                    return (
                      <div key={i} className="flex items-start gap-3 rounded-2xl border border-[#E6EDF4] bg-white p-3.5 shadow-[0_1px_6px_rgba(25,60,120,0.04)] transition-shadow hover:shadow-[0_4px_14px_rgba(25,60,120,0.09)]">
                        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-[#DDFBF4] to-[#E4FAFC] text-[#00C4B4]">
                          <Percent className="h-6 w-6" aria-hidden />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[22px] font-extrabold leading-none text-[#10234F]">{formatBps(s.bps)}</p>
                          <p className="mt-1 text-[13px] font-bold text-[#10234F]">{range.label}</p>
                          <p className="mt-0.5 text-[11.5px] leading-relaxed text-[#8A94A6]">{range.sub}</p>
                        </div>
                      </div>
                    );
                  })}
                  {/* minimum fee tile */}
                  <div className="flex items-start gap-3 rounded-2xl border border-[#F3D9A4] bg-gradient-to-br from-[#FDF4E3] to-[#FEF9F0] p-3.5 shadow-[0_1px_6px_rgba(25,60,120,0.04)]">
                    <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-white/80 text-[#B45309]">
                      <LockKeyhole className="h-6 w-6" aria-hidden />
                    </div>
                    <div className="min-w-0">
                      <p className="text-[22px] font-extrabold leading-none text-[#B45309]">{rm2(minFeeMinor)}</p>
                      <p className="mt-1 text-[13px] font-bold text-[#10234F]">Minimum fee · per seller order</p>
                      <p className="mt-0.5 text-[11.5px] leading-relaxed text-[#8A94A6]">
                        A floor on the TOTAL fee, never an extra charge — an order whose progressive total falls
                        below it pays the minimum instead (e.g. a RM20 order pays {rm2(minFeeMinor)}).
                      </p>
                    </div>
                  </div>
                </div>
                <p className="text-[12px] leading-relaxed text-[#5A6B84]">
                  Marginal pricing: each band rate applies only to the portion of the order inside that band, so fees
                  never jump at a boundary. The fee is calculated <span className="font-semibold">once per seller order</span> —
                  in a multi-vendor checkout every seller order is priced separately from the first band.
                </p>
              </div>
            )}
          </SectionCard>

          <SectionCard icon={Calculator} iconCls="text-[#2388D8]" title="Fee calculation examples">
            {stages.length === 0 ? (
              <EmptyState title="Examples unavailable" hint="Activate a progressive config to compute live examples." />
            ) : (
              <div className={cn("overflow-x-auto", SCROLL)}>
                <table className="w-full min-w-[520px] text-left text-[13px]">
                  <thead>
                    <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                      <th className="rounded-l-lg px-3 py-2.5">Order subtotal</th>
                      <th className="px-3 py-2.5">Progressive total</th>
                      <th className="px-3 py-2.5">Platform fee</th>
                      <th className="rounded-r-lg px-3 py-2.5 text-right">Effective rate</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDF2F7]">
                    {examples.map((x) => (
                      <tr key={x.subtotal} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                        <td className="px-3 py-2.5 font-semibold text-[#3A4A6B]">{rm2(x.subtotal)}</td>
                        <td className="px-3 py-2.5 text-[#5A6B84]">
                          {rm2(x.raw)}
                          {x.minApplied ? <span className="ml-2 rounded-md bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-bold text-[#B45309]">min applied</span> : null}
                        </td>
                        <td className="px-3 py-2.5 font-bold text-[#0D9488]">{rm2(x.fee)}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-[#3A4A6B]">{(x.effBps / 100).toFixed(2)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SectionCard>

          <SectionCard icon={History} iconCls="text-[#F59E0B]" title="Configuration history"
            actions={
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="flex h-9 items-center gap-1.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-4 text-[12px] font-bold text-white shadow-[0_4px_12px_rgba(0,196,180,0.3)] transition-all hover:shadow-[0_6px_16px_rgba(0,196,180,0.45)]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden /> New version
              </button>
            }>
            {configsError ? (
              <ErrorBanner message={configsError} onRetry={refetchConfigs} />
            ) : configsLoading && !configsData ? (
              <Skeleton className="h-64" />
            ) : !configsData || configsData.configs.length === 0 ? (
              <EmptyState title="No pricing versions yet" hint="Create the launch progressive config: 2% first RM100, 1% next RM400, 0.75% above, minimum RM1 per seller order." />
            ) : (
              <div className={cn("overflow-x-auto", SCROLL)}>
                <table className="w-full min-w-[760px] text-left text-[13px]">
                  <thead>
                    <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                      <th className="rounded-l-lg px-3 py-2.5">Version</th>
                      <th className="px-3 py-2.5">Name</th>
                      <th className="px-3 py-2.5">Stages</th>
                      <th className="px-3 py-2.5">Min fee</th>
                      <th className="px-3 py-2.5">Orders priced</th>
                      <th className="px-3 py-2.5">Status</th>
                      <th className="rounded-r-lg px-3 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDF2F7]">
                    {configsData.configs.map((c) => {
                      const priced = pricedCount(c);
                      const locked = priced > 0;
                      const removable = !c.isActive && !locked;
                      const removeTitle = c.isActive
                        ? "The active version cannot be removed — activate another version first"
                        : locked
                          ? `Immutable — priced ${priced} order${priced === 1 ? "" : "s"}`
                          : "Remove this draft (password + MFA)";
                      return (
                        <tr key={c.id} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                          <td className="px-3 py-2.5 font-bold text-[#10234F]">v{c.version}</td>
                          <td className="px-3 py-2.5 align-top text-[#3A4A6B]">
                            <p className="font-semibold">{c.name}</p>
                            {c.note ? <p className="text-[11px] text-[#8A94A6]">{c.note}</p> : null}
                            <p className="text-[11px] text-[#8A94A6]">
                              by {c.createdByEmail ?? "—"} · {fmtDT(c.createdAt)}
                            </p>
                          </td>
                          <td className="px-3 py-2.5 align-top text-[11.5px] text-[#5A6B84]">{stagePhrase(c.stages)}</td>
                          <td className="px-3 py-2.5 align-top tabular-nums text-[#3A4A6B]">{rm2(c.minFeeMinor)}</td>
                          <td className="px-3 py-2.5 align-top tabular-nums text-[#3A4A6B]">{ordersBy.get(c.version) ?? 0}</td>
                          <td className="px-3 py-2.5 align-top">
                            {c.isActive ? (
                              <div className="flex flex-col items-start gap-1">
                                <span className="inline-flex items-center gap-1 rounded-full bg-[#DCF5E3] px-2.5 py-1 text-[10.5px] font-extrabold uppercase tracking-wide text-[#1E9E50]">
                                  <BadgeCheck className="h-3.5 w-3.5" aria-hidden /> Active
                                </span>
                                <span className="text-[10.5px] font-semibold leading-tight text-[#8A94A6]">
                                  since {fmtDT(c.effectiveFrom).toUpperCase()}
                                </span>
                              </div>
                            ) : c.effectiveTo ? (
                              <div className="flex flex-col items-start gap-1">
                                <span className="inline-flex items-center gap-1 rounded-full bg-[#EEF3F8] px-2.5 py-1 text-[10.5px] font-extrabold uppercase tracking-wide text-[#5A6B84]">
                                  Retired
                                </span>
                                <span className="text-[10.5px] font-semibold leading-tight text-[#8A94A6]">
                                  {fmtDT(c.effectiveTo).toUpperCase()}
                                </span>
                              </div>
                            ) : (
                              <div className="flex flex-col items-start gap-1">
                                <span className="inline-flex items-center rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[10.5px] font-extrabold uppercase tracking-wide text-[#B45309]">
                                  Draft
                                </span>
                                <span className="text-[10.5px] font-semibold leading-tight text-[#8A94A6]">never activated</span>
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right align-top">
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {c.isActive ? (
                                <span className="inline-flex items-center rounded-full bg-[#DCF5E3] px-2.5 py-1 text-[10.5px] font-extrabold uppercase tracking-wide text-[#1E9E50]">live</span>
                              ) : (
                                <Button size="sm" variant="outline" className="rounded-full" onClick={() => setActivateTarget(c)}>
                                  Activate…
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 gap-1.5 rounded-full px-2.5"
                                onClick={() => openEdit(c)}
                                title={locked ? "Amend name / note (fee mathematics frozen — password + MFA)" : "Amend this version (password + MFA)"}
                                aria-label={`Amend fee version v${c.version}`}
                              >
                                <Pencil className="h-3.5 w-3.5" aria-hidden />
                                <span className="hidden lg:inline">Edit</span>
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 gap-1.5 rounded-full px-2.5"
                                onClick={() => {
                                  setRemovePassword("");
                                  setRemoveCode("");
                                  setRemoveError(null);
                                  setRemoveTarget(c);
                                }}
                                disabled={!removable}
                                title={removeTitle}
                                aria-label={`Remove fee version v${c.version}`}
                              >
                                <Trash2 className="h-3.5 w-3.5" aria-hidden />
                                <span className="hidden lg:inline">Remove</span>
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 gap-1.5 rounded-full px-2.5"
                                onClick={() => {
                                  setLogPassword("");
                                  setLogCode("");
                                  setLogError(null);
                                  setLogEntries(null);
                                  setLogTarget(c);
                                }}
                                title="Change log (password + MFA)"
                                aria-label={`Change log for fee version v${c.version}`}
                              >
                                <ScrollText className="h-3.5 w-3.5" aria-hidden />
                                <span className="hidden lg:inline">Log</span>
                              </Button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <p className="mt-3 text-[11.5px] leading-relaxed text-[#8A94A6]">
              Activation is exclusive and the retired row is kept forever. A version that has priced orders is frozen
              history (only its display name and note stay editable); a never-priced draft can be amended or removed
              after password + MFA. Historical orders keep the version they were priced under
              ({ordersBy.get(null) ?? 0} pre-progressive orders run on frozen legacy snapshots).
            </p>
          </SectionCard>
        </div>

        {/* ------------------------------ right column ------------------------------ */}
        <div className="space-y-5">
          <FeeCalculator activeConfig={activeConfig} />

          <SectionCard icon={Info} iconCls="text-[#8A94A6]" title="How fees are applied">
            <ol className="space-y-3">
              {[
                { icon: Layers, text: "Calculated once per seller order on the eligible subtotal (items − discounts; shipping and tax excluded), then allocated across the order's product lines." },
                { icon: Zap, text: "Frozen onto the order at checkout: fee version, campaign, per-line amounts and the full breakdown snapshot. Payment confirmation, refunds, settlement and reports all read the frozen values — fees are never recomputed." },
                { icon: Banknote, text: "PSP processing charges are booked SEPARATELY as seller-borne pass-through (PLATFORM:PSP_PASS_THROUGH) — they are never platform revenue and never combined with the platform fee." },
                { icon: CheckCircle2, text: "Refunds reverse the platform fee proportionally from the frozen snapshot (T5 journal), so ledger integrity is preserved end-to-end." },
              ].map((row, i) => (
                <li key={i} className="flex items-start gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#DDFBF4] to-[#E4FAFC] text-[#0D9488]">
                    <row.icon className="h-4.5 w-4.5 h-[18px] w-[18px]" aria-hidden />
                  </div>
                  <p className="text-[12.5px] leading-relaxed text-[#41556F]">{row.text}</p>
                </li>
              ))}
            </ol>
          </SectionCard>
        </div>
      </div>

      {/* ------------------------- New version dialog ------------------------- */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>New progressive pricing version</DialogTitle>
            <DialogDescription>
              A version that has priced orders is immutable history; before that you can amend it after full re-auth
              (password + MFA). Activate separately to make a version live.
            </DialogDescription>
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
              Stages are cumulative upper bounds: stage 1 covers RM0 → its bound, stage 2 up to the next, the final
              stage is open-ended. Rates accept up to 2 decimals and are stored as integer basis points.
            </p>
            <div className="space-y-1">
              <Label>Note (optional)</Label>
              <Input value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} placeholder="e.g. launch pricing" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" onClick={() => void create()} disabled={createBusy}>
              {createBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Create version
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------- Activate — password + MFA re-auth ------------------- */}
      <Dialog
        open={activateTarget != null}
        onOpenChange={(o) => {
          if (!actBusy) {
            if (!o) {
              setActivateTarget(null);
              setActPassword("");
              setActCode("");
              setActError(null);
            }
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5 text-[#F59E0B]" aria-hidden />
              Activate fee version v{activateTarget?.version}
            </DialogTitle>
            <DialogDescription>
              Activation swaps the live fee mathematics for every new order on the platform. Enter your current
              password and an authenticator code to authorize it. The same code cannot be reused.
            </DialogDescription>
          </DialogHeader>
          <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-[12px] leading-relaxed text-amber-800">
            <p className="font-bold">What activation does:</p>
            <ul className="mt-1 list-disc space-y-1 pl-4">
              <li>New orders are priced under <span className="font-semibold">v{activateTarget?.version} — {activateTarget?.name}</span> from the next checkout.</li>
              <li>The currently active version is retired (kept forever as history).</li>
              <li>Historical orders are never recomputed — they keep their frozen snapshots.</li>
            </ul>
          </div>
          <div className="space-y-3">
            <ReAuthFields
              idPrefix="pf-act"
              password={actPassword}
              onPassword={setActPassword}
              code={actCode}
              onCode={setActCode}
              busy={actBusy}
              error={actError}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setActivateTarget(null)} disabled={actBusy}>Cancel</Button>
            <Button
              className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
              onClick={() => void activate()}
              disabled={actBusy || !actPassword || actCode.trim().length < 6}
            >
              {actBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <Zap className="h-4 w-4" aria-hidden />}
              Activate v{activateTarget?.version}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------- Amend — password + MFA re-auth ------------------- */}
      <Dialog
        open={editTarget != null}
        onOpenChange={(o) => {
          if (!editBusy && !o) {
            setEditTarget(null);
            setEditPassword("");
            setEditCode("");
            setEditError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="h-5 w-5 text-[#0D9488]" aria-hidden />
              Amend fee version v{editTarget?.version}
            </DialogTitle>
            <DialogDescription>
              Amend the version in place — no new version is minted. Every amendment is verified with your current
              password and an authenticator code, and lands in this version's change log.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {editTarget && stagesLocked(editTarget) ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-[12px] leading-relaxed text-amber-800">
                <p className="font-bold">Fee mathematics is frozen:</p>
                <p className="mt-1">
                  This version has priced {pricedCount(editTarget)} order{pricedCount(editTarget) === 1 ? "" : "s"} — the
                  stages and minimum fee are immutable history. Only the display name and note can be amended.
                </p>
                <p className="mt-1.5 rounded-lg bg-white/70 px-2 py-1.5 font-semibold text-[#10234F]">
                  {stagePhrase(editTarget.stages)} · min {rm2(editTarget.minFeeMinor)}
                </p>
              </div>
            ) : editTarget?.isActive ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50/80 px-3.5 py-3 text-[12px] leading-relaxed text-amber-800">
                <p className="font-bold">This version is LIVE:</p>
                <p className="mt-1">
                  Amending the stages changes the fee mathematics for every new order immediately. Orders already
                  priced keep their frozen snapshots.
                </p>
              </div>
            ) : null}
            <div className="space-y-1">
              <Label htmlFor="pf-edit-name">Version name</Label>
              <Input
                id="pf-edit-name"
                value={editForm.name}
                onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
                disabled={editBusy}
              />
            </div>
            {editTarget && !stagesLocked(editTarget) ? (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label className="text-[11px]">Stage 1 %</Label>
                  <Input inputMode="decimal" value={editForm.s1Percent} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, s1Percent: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">up to RM</Label>
                  <Input inputMode="decimal" value={editForm.s1Upto} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, s1Upto: e.target.value }))} />
                </div>
                <div />
                <div className="space-y-1">
                  <Label className="text-[11px]">Stage 2 %</Label>
                  <Input inputMode="decimal" value={editForm.s2Percent} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, s2Percent: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">up to RM</Label>
                  <Input inputMode="decimal" value={editForm.s2Upto} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, s2Upto: e.target.value }))} />
                </div>
                <div />
                <div className="space-y-1">
                  <Label className="text-[11px]">Stage 3 % (above)</Label>
                  <Input inputMode="decimal" value={editForm.s3Percent} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, s3Percent: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label className="text-[11px]">Minimum fee RM</Label>
                  <Input inputMode="decimal" value={editForm.minFee} disabled={editBusy} onChange={(e) => setEditForm((f) => ({ ...f, minFee: e.target.value }))} />
                </div>
              </div>
            ) : null}
            <div className="space-y-1">
              <Label htmlFor="pf-edit-note">Note (optional)</Label>
              <Input
                id="pf-edit-note"
                value={editForm.note}
                placeholder="e.g. amended launch pricing"
                disabled={editBusy}
                onChange={(e) => setEditForm((f) => ({ ...f, note: e.target.value }))}
              />
            </div>
            <ReAuthFields
              idPrefix="pf-edit"
              password={editPassword}
              onPassword={setEditPassword}
              code={editCode}
              onCode={setEditCode}
              busy={editBusy}
              error={editError}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setEditTarget(null)} disabled={editBusy}>Cancel</Button>
            <Button
              className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
              onClick={() => void submitEdit()}
              disabled={editBusy || !editPassword || editCode.trim().length < 6 || !editForm.name.trim()}
            >
              {editBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Amend version
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ------------------ Remove — password + MFA re-auth ------------------- */}
      <Dialog
        open={removeTarget != null}
        onOpenChange={(o) => {
          if (!removeBusy && !o) {
            setRemoveTarget(null);
            setRemovePassword("");
            setRemoveCode("");
            setRemoveError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Trash2 className="h-5 w-5 text-[#EF4444]" aria-hidden />
              Remove fee version v{removeTarget?.version}
            </DialogTitle>
            <DialogDescription>
              Removal is permanent. Allowed only because this draft has never priced an order — nothing references it
              and the version number is never reused.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {removeTarget ? (
              <div className="rounded-xl border border-[#F5C6C6] bg-[#FEF2F2] px-3.5 py-3 text-[12px] leading-relaxed text-[#7A2E2E]">
                <p className="font-bold">{removeTarget.name}</p>
                <p className="mt-1 font-semibold">{stagePhrase(removeTarget.stages)} · min {rm2(removeTarget.minFeeMinor)}</p>
                <p className="mt-1">This cannot be undone. Verify with your password and an authenticator code to remove it.</p>
              </div>
            ) : null}
            <ReAuthFields
              idPrefix="pf-rm"
              password={removePassword}
              onPassword={setRemovePassword}
              code={removeCode}
              onCode={setRemoveCode}
              busy={removeBusy}
              error={removeError}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setRemoveTarget(null)} disabled={removeBusy}>Cancel</Button>
            <Button
              className="rounded-full bg-red-600 font-bold text-white hover:bg-red-700"
              onClick={() => void submitRemove()}
              disabled={removeBusy || !removePassword || removeCode.trim().length < 6}
            >
              {removeBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Remove version
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* --------------- Change log — password + MFA to unlock ---------------- */}
      <Dialog
        open={logTarget != null}
        onOpenChange={(o) => {
          if (!logBusy && !o) {
            setLogTarget(null);
            setLogPassword("");
            setLogCode("");
            setLogError(null);
            setLogEntries(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ScrollText className="h-5 w-5 text-[#F59E0B]" aria-hidden />
              Change log · v{logTarget?.version}
              {logEntries ? (
                <span className="ml-1 rounded-full bg-[#EEF3F8] px-2 py-0.5 text-[10.5px] font-bold text-[#5A6B84]">
                  {logEntries.length} entr{logEntries.length === 1 ? "y" : "ies"}
                </span>
              ) : null}
            </DialogTitle>
            <DialogDescription>
              {logEntries == null
                ? "Every change to this version is logged — creation, amendments, activation and removal. Verify with your password and an authenticator code to unlock the log."
                : "Full audited history of this fee version, newest first."}
            </DialogDescription>
          </DialogHeader>
          {logEntries == null ? (
            <div className="space-y-3">
              <ReAuthFields
                idPrefix="pf-log"
                password={logPassword}
                onPassword={setLogPassword}
                code={logCode}
                onCode={setLogCode}
                busy={logBusy}
                error={logError}
              />
            </div>
          ) : logEntries.length === 0 ? (
            <EmptyState title="No recorded changes" hint="This version has no audit entries yet." />
          ) : (
            <ol className={cn("max-h-96 space-y-2.5 overflow-y-auto pr-1", SCROLL)}>
              {logEntries.map((entry) => (
                <LogEntryRow key={entry.id} entry={entry} />
              ))}
            </ol>
          )}
          <DialogFooter>
            {logEntries != null ? (
              <>
                <Button
                  variant="outline"
                  className="rounded-full"
                  onClick={() => {
                    setLogEntries(null);
                    setLogPassword("");
                    setLogCode("");
                    setLogError(null);
                  }}
                  disabled={logBusy}
                >
                  Lock again
                </Button>
                <Button variant="outline" className="rounded-full" onClick={() => setLogTarget(null)}>
                  Done
                </Button>
              </>
            ) : (
              <>
                <Button variant="outline" className="rounded-full" onClick={() => setLogTarget(null)} disabled={logBusy}>Cancel</Button>
                <Button
                  className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
                  onClick={() => void submitLog()}
                  disabled={logBusy || !logPassword || logCode.trim().length < 6}
                >
                  {logBusy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
                  Unlock log
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------- log entry row */

/** One change-log entry: friendly action, admin, timestamp and the audit
 *  before/after snapshot (compact mono — raw audit truth, never prettified
 *  into something it isn't). */
function LogEntryRow({ entry }: { entry: FeeConfigLogEntry }) {
  const label =
    entry.action === "fee_config.create"
      ? "Created"
      : entry.action === "fee_config.activate"
        ? "Activated"
        : entry.action === "fee_config.edit"
          ? "Amended"
          : entry.action === "fee_config.remove"
            ? "Removed"
            : entry.action.replace(/^fee_config\./, "").replace(/_/g, " ");
  const tone =
    entry.action === "fee_config.activate"
      ? "bg-[#DCF5E3] text-[#1E9E50]"
      : entry.action === "fee_config.remove"
        ? "bg-[#FDEBEB] text-[#B91C1C]"
        : entry.action === "fee_config.edit"
          ? "bg-[#FEF3C7] text-[#B45309]"
          : "bg-[#EEF3F8] text-[#5A6B84]";

  const asObj = (v: unknown): Record<string, unknown> | null =>
    v != null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  const beforeObj = asObj(entry.before);
  const afterObj = asObj(entry.after);

  // Counterparty activation rows: this version was retired by ANOTHER
  // version's activation (or this version was the one activated).
  const counterpartNote =
    entry.relation === "counterparty" && entry.action === "fee_config.activate"
      ? beforeObj && beforeObj.version != null
        ? `v${afterObj?.version} was activated — this version was retired`
        : `this version was activated`
      : null;

  const snapshotLine = (v: unknown): string | null => {
    if (v == null) return null;
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  };

  return (
    <li className="rounded-xl border border-[#E6EDF4] bg-white p-3 shadow-[0_1px_4px_rgba(25,60,120,0.04)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className={cn("inline-flex items-center rounded-full px-2.5 py-1 text-[10.5px] font-extrabold uppercase tracking-wide", tone)}>
          {label}
        </span>
        <span className="text-[10.5px] font-semibold text-[#8A94A6]">{fmtDT(entry.createdAt).toUpperCase()}</span>
      </div>
      <p className="mt-1.5 text-[11.5px] text-[#5A6B84]">by {entry.adminEmail}</p>
      {counterpartNote ? <p className="mt-1 text-[11.5px] font-semibold text-[#B45309]">{counterpartNote}</p> : null}
      {entry.relation === "self" && entry.action === "fee_config.activate" && beforeObj?.version != null ? (
        <p className="mt-1 text-[11.5px] font-semibold text-[#B45309]">retired v{String(beforeObj.version)}</p>
      ) : null}
      {snapshotLine(entry.before) ? (
        <p className="mt-1.5 break-all font-mono text-[10px] leading-relaxed text-[#8A94A6]">
          <span className="font-bold text-[#5A6B84]">before </span>{snapshotLine(entry.before)}
        </p>
      ) : null}
      {snapshotLine(entry.after) ? (
        <p className="mt-1 break-all font-mono text-[10px] leading-relaxed text-[#8A94A6]">
          <span className="font-bold text-[#5A6B84]">after </span>{snapshotLine(entry.after)}
        </p>
      ) : null}
    </li>
  );
}

function FeeCalculator({ activeConfig }: { activeConfig: FeeConfigRow | null }) {
  const [price, setPrice] = useState("150.00");
  const [result, setResult] = useState<SimulateData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const debounced = useDebounced(price, 450);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        const body: SimulateBody = { priceMinor: toMinor(price || "0"), qty: 1, discountMinor: 0, shippingMinor: 0 };
        const res = await apiSend<SimulateData>("/api/admin/commission/simulate", "POST", body);
        if (!cancelled) {
          setResult(res);
          setErr(null);
        }
      } catch (e) {
        if (!cancelled) {
          setResult(null);
          setErr(e instanceof Error ? e.message : "Simulation unavailable");
        }
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [debounced, price]);

  const trace = asTrace(result?.trace);
  const progressive = trace.pricing_mode === "progressive";
  const stages = activeConfig?.stages ?? [];
  const subtotalMinor = toMinor(price || "0");
  const parts = useMemo(() => {
    if (stages.length === 0 || subtotalMinor <= 0) return [];
    const raw = rawProgressiveFeeMinor(subtotalMinor, stages);
    return stagePartsExact(subtotalMinor, stages, raw);
  }, [stages, subtotalMinor]);

  return (
    <SectionCard
      icon={Calculator}
      iconCls="text-[#F59E0B]"
      title="Fee calculator"
      actions={
        result ? (
          <span className="flex items-center gap-1.5 rounded-full bg-[#F0F9FB] px-3 py-1 text-[11px] font-semibold text-[#0D9488]">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
              <span className="relative h-1.5 w-1.5 rounded-full bg-[#22C55E]" />
            </span>
            server-verified
          </span>
        ) : null
      }
    >
      <div className="space-y-3">
        <div className="space-y-1">
          <Label htmlFor="pf-calc-price" className="text-[11px] font-bold uppercase tracking-wide text-[#8A94A6]">
            Order subtotal (RM, one seller order)
          </Label>
          <Input
            id="pf-calc-price"
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            className="h-11 rounded-xl text-[15px] font-bold"
          />
        </div>

        {err ? (
          <ErrorBanner message={err} onRetry={() => setPrice((p) => p)} />
        ) : !result ? (
          <Skeleton className="h-40" />
        ) : (
          <div className="space-y-2.5 rounded-2xl border border-[#E6EDF4] bg-[#F7FAFD] p-3.5">
            {progressive && parts.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">Tier breakdown</p>
                {parts.map((p, i) => {
                  const range = stageRange(stages, i);
                  return (
                    <div key={i} className="flex items-center justify-between text-[12.5px]">
                      <span className="text-[#5A6B84]">
                        {range.label} <span className="font-semibold text-[#0D9488]">{formatBps(p.bps)}</span>
                        <span className="ml-1.5 text-[11px] text-[#8A94A6]">× {rm2(p.portionMinor)}</span>
                      </span>
                      <span className="font-semibold tabular-nums text-[#10234F]">{rm2(p.feeMinor)}</span>
                    </div>
                  );
                })}
                <div className="border-t border-[#E6EDF4] pt-1.5" />
              </div>
            ) : null}

            {trace.min_fee_applied ? (
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="text-[#B45309]">Minimum fee floor applied (raw total {rm2(trace.standard_fee_minor ?? 0)})</span>
                <span className="font-semibold tabular-nums text-[#B45309]">{rm2(trace.min_fee_minor ?? 0)}</span>
              </div>
            ) : null}
            {trace.campaign_name ? (
              <div className="flex items-center justify-between text-[12.5px]">
                <span className="text-[#B45309]">Campaign “{trace.campaign_name}” cap</span>
                <span className="font-semibold tabular-nums text-[#B45309]">− {rm2(trace.campaign_savings_minor ?? 0)}</span>
              </div>
            ) : null}

            <div className="flex items-center justify-between">
              <span className="text-[13px] font-bold text-[#10234F]">Platform fee</span>
              <span className="text-[22px] font-extrabold tabular-nums text-[#0D9488]">{formatMinor(result.commissionMinor)}</span>
            </div>
            <div className="flex items-center justify-between text-[12.5px]">
              <span className="text-[#5A6B84]">Estimated seller proceeds (before PSP charges)</span>
              <span className="font-semibold tabular-nums text-[#10234F]">{formatMinor(result.sellerNetMinor)}</span>
            </div>
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {progressive ? (
                <span className="rounded-full bg-[#DDFBF4] px-2.5 py-1 text-[10.5px] font-bold text-[#0D9488]">
                  progressive v{trace.fee_config_version ?? "?"}
                </span>
              ) : (
                <span className="rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[10.5px] font-bold text-[#B45309]">
                  legacy chain · {(trace.rule_source ?? "global").replace(/_/g, " ")}
                </span>
              )}
              {trace.effective_permille != null ? (
                <span className="rounded-full bg-[#EEF3F8] px-2.5 py-1 text-[10.5px] font-semibold text-[#5A6B84]">
                  effective {formatPermille(trace.effective_permille)}
                </span>
              ) : null}
              <span className="rounded-full bg-[#EEF3F8] px-2.5 py-1 text-[10.5px] font-semibold text-[#5A6B84]">
                payout hold {result.holdDays}d
              </span>
              {(trace.flags ?? []).map((f) => (
                <span key={f} className="rounded-full bg-[#FEF3C7] px-2.5 py-1 text-[10.5px] font-semibold text-[#B45309]">
                  {f.replace(/_/g, " ")}
                </span>
              ))}
            </div>
          </div>
        )}
        <p className="text-[11px] leading-relaxed text-[#8A94A6]">
          Live simulation against the saved configuration (debounced). PSP processing charges are estimates only —
          actual provider costs are booked from provider data at settlement.
        </p>
      </div>
    </SectionCard>
  );
}

/* =================================================================== */
/* TAB 2 — CAMPAIGNS                                                    */
/* =================================================================== */

function CampaignsTab() {
  const list = useApi<CampaignsData>("/api/admin/fee-campaigns");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    name: "RM1 Days — Black Friday",
    description: "",
    startsAt: "",
    endsAt: "",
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
    <div className="space-y-5">
      <SectionCard
        icon={Sparkles}
        iconCls="text-[#F59E0B]"
        title="RM1 Days — promotional fee-cap campaigns"
        actions={
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex h-9 items-center gap-1.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-4 text-[12px] font-bold text-white shadow-[0_4px_12px_rgba(0,196,180,0.3)] transition-all hover:shadow-[0_6px_16px_rgba(0,196,180,0.45)]"
          >
            <Plus className="h-3.5 w-3.5" aria-hidden /> New campaign
          </button>
        }
      >
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          During an active campaign the platform fee per qualifying seller order is capped (e.g. RM1). Standard
          progressive pricing is untouched; PSP processing charges are never discounted. Reusable for Black Friday,
          11.11, 12.12, Ramadan…
        </p>
        {list.error ? (
          <ErrorBanner message={list.error} onRetry={() => void list.refetch()} />
        ) : list.loading && !list.data ? (
          <Skeleton className="h-56" />
        ) : !list.data || list.data.campaigns.length === 0 ? (
          <EmptyState title="No campaigns yet" hint="Create the Black Friday RM1 campaign: cap the platform fee at RM1 per seller order for the campaign window." />
        ) : (
          <div className={cn("overflow-x-auto", SCROLL)}>
            <table className="w-full min-w-[720px] text-left text-[13px]">
              <thead>
                <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                  <th className="rounded-l-lg px-3 py-2.5">Campaign</th>
                  <th className="px-3 py-2.5">Window (Asia/Kuala_Lumpur)</th>
                  <th className="px-3 py-2.5">Fee cap</th>
                  <th className="px-3 py-2.5">Report</th>
                  <th className="px-3 py-2.5">Status</th>
                  <th className="rounded-r-lg px-3 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF2F7]">
                {list.data.campaigns.map((c) => (
                  <tr key={c.id} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                    <td className="px-3 py-2.5 align-top text-[#3A4A6B]">
                      <p className="font-semibold">{c.name}</p>
                      {c.description ? <p className="text-[11px] text-[#8A94A6]">{c.description}</p> : null}
                      <p className="text-[11px] text-[#8A94A6]">by {c.createdByEmail ?? "—"} · {fmtDT(c.createdAt)}</p>
                    </td>
                    <td className="px-3 py-2.5 align-top text-[11.5px] text-[#5A6B84]">
                      {fmtDT(c.startsAt)} → {fmtDT(c.endsAt)}
                    </td>
                    <td className="px-3 py-2.5 align-top font-bold tabular-nums text-[#10234F]">{rm2(c.feeCapMinor)}</td>
                    <td className="px-3 py-2.5 align-top text-[11.5px] text-[#5A6B84]">
                      {c.report ? (
                        <>
                          <p className="font-semibold text-[#3A4A6B]">{c.report.qualifyingOrders} orders</p>
                          <p>{rm2(c.report.platformFeesChargedMinor)} platform fees charged</p>
                          <p className="text-[#B45309]">{rm2(c.report.totalSavingsMinor)} seller savings</p>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      {!c.isActive ? <StatusPill tone="slate">disabled</StatusPill>
                        : c.status === "active" ? <StatusPill tone="green">active now</StatusPill>
                        : c.status === "expired" ? <StatusPill tone="slate">expired</StatusPill>
                        : <StatusPill tone="amber">scheduled</StatusPill>}
                    </td>
                    <td className="px-3 py-2.5 text-right align-top">
                      <Button size="sm" variant="outline" className="rounded-full" onClick={() => void toggle(c)}>
                        {c.isActive ? "Disable" : "Enable"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      <SectionCard icon={CalendarClock} iconCls="text-[#2388D8]" title="Fee holidays — 0% waiver windows">
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          Holidays zero the platform fee for the scoped sellers/categories during their window. They apply in BOTH
          pricing modes (they outrank the progressive engine) — use them deliberately. PSP processing charges are
          unaffected.
        </p>
        <FeeHolidaysView embedded />
      </SectionCard>

      {/* ------------------------- New campaign dialog ------------------------- */}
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
                Qualifying seller orders pay at most this platform fee during the window. PSP processing charges
                remain separately chargeable to sellers.
              </p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setOpen(false)}>Cancel</Button>
            <Button className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" onClick={() => void create()} disabled={busy || !form.startsAt || !form.endsAt}>
              {busy ? "Creating…" : "Create campaign"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* =================================================================== */
/* TAB 3 — PSP FEES                                                     */
/* =================================================================== */

function PspTab({ navigate }: { navigate: AdminNav["navigate"] }) {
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
      next[m.key] = { percent: r ? formatBps(r.bps).replace("%", "") : "", fixedMinor: r ? (r.fixedMinor / 100).toFixed(2) : "0.00" };
    }
    setRows(next);
    setDefPercent(api.data.schedule.default ? formatBps(api.data.schedule.default.bps).replace("%", "") : "");
    setDefFixed(api.data.schedule.default ? (api.data.schedule.default.fixedMinor / 100).toFixed(2) : "0.00");
  }, [api.data]);

  const save = async () => {
    setBusy(true);
    try {
      const methods: Record<string, { bps: number; fixedMinor: number }> = {};
      for (const [key, r] of Object.entries(rows)) {
        if (r.percent === "") continue;
        methods[key] = { bps: requireBps(`${key} rate`, r.percent), fixedMinor: toMinor(r.fixedMinor) };
      }
      await apiSend("/api/admin/psp-fee-schedule", "PUT", {
        methods,
        default: defPercent !== "" ? { bps: requireBps("Default rate", defPercent), fixedMinor: toMinor(defFixed) } : null,
      });
      toast.success("PSP estimate schedule saved", { description: "Seller previews now show estimated processing charges." });
      void api.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <SoftBanner tone="blue" icon={Banknote} title="Payment-provider charges are separate from NOMOFEE platform fees">
        Platform fees (progressive, above) are NOMOFEE revenue. PSP processing charges are seller-borne
        <span className="font-semibold"> pass-through</span> booked against PLATFORM:PSP_PASS_THROUGH from actual
        provider data — never platform revenue, never combined with the platform fee, and never discounted by
        campaigns. Sellers see order subtotal, platform fee, estimated PSP charges and proceeds separately.
      </SoftBanner>

      <SectionCard icon={Banknote} iconCls="text-[#10B981]" title="PSP processing estimates"
        actions={
          <Button size="sm" className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" onClick={() => void save()} disabled={busy}>
            {busy ? "Saving…" : "Save schedule"}
          </Button>
        }>
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          Estimated provider rates for seller-facing pricing previews ONLY — actual charges are booked from provider
          data (payment webhook / settlement reconciliation), never from this schedule. Enter rates ONLY from a real
          provider price sheet — NOMOFEE never invents provider pricing.
        </p>
        {api.error ? (
          <ErrorBanner message={api.error} onRetry={() => void api.refetch()} />
        ) : !api.data ? (
          <Skeleton className="h-56" />
        ) : (
          <div className={cn("overflow-x-auto", SCROLL)}>
            <table className="w-full min-w-[480px] text-left text-[13px]">
              <thead>
                <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                  <th className="rounded-l-lg px-3 py-2.5">Payment method</th>
                  <th className="px-3 py-2.5">Estimated %</th>
                  <th className="rounded-r-lg px-3 py-2.5">Estimated fixed fee RM</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF2F7]">
                {api.data.methodOptions.map((m) => (
                  <tr key={m.key} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                    <td className="px-3 py-2.5 font-semibold text-[#3A4A6B]">{m.label}</td>
                    <td className="px-3 py-2.5">
                      <Input
                        inputMode="decimal"
                        placeholder="—"
                        aria-label={`${m.label} estimated percent`}
                        className="h-9 w-24 rounded-lg"
                        value={rows[m.key]?.percent ?? ""}
                        onChange={(e) => setRows((r) => ({ ...r, [m.key]: { percent: e.target.value, fixedMinor: r[m.key]?.fixedMinor ?? "0.00" } }))}
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <Input
                        inputMode="decimal"
                        aria-label={`${m.label} estimated fixed fee`}
                        className="h-9 w-24 rounded-lg"
                        value={rows[m.key]?.fixedMinor ?? "0.00"}
                        onChange={(e) => setRows((r) => ({ ...r, [m.key]: { percent: r[m.key]?.percent ?? "", fixedMinor: e.target.value } }))}
                      />
                    </td>
                  </tr>
                ))}
                <tr className="bg-white">
                  <td className="px-3 py-2.5 font-bold text-[#10234F]">Default (method not selected)</td>
                  <td className="px-3 py-2.5">
                    <Input inputMode="decimal" placeholder="—" aria-label="Default estimated percent" className="h-9 w-24 rounded-lg" value={defPercent} onChange={(e) => setDefPercent(e.target.value)} />
                  </td>
                  <td className="px-3 py-2.5">
                    <Input inputMode="decimal" aria-label="Default estimated fixed fee" className="h-9 w-24 rounded-lg" value={defFixed} onChange={(e) => setDefFixed(e.target.value)} />
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-[11px] text-[#8A94A6]">
          Leave a method blank to exclude it from estimates. Sellers see “payment processing charged separately” until
          you configure reliable rates.
        </p>
      </SectionCard>

      {/* 2026-12-11 PSP consolidation: split settlement / provider adapter
          statuses / gateway settings moved to the dedicated Payment Gateway
          console (Finance → Payment Gateway). This tab keeps ONLY the
          seller-facing cost estimates — the fee-side concern. */}
      <SectionCard icon={Webhook} iconCls="text-[#2388D8]" title="PSP split settlement & gateway status">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E6EDF4] bg-[#F7FAFD] p-3.5">
          <div className="min-w-0">
            <p className="text-[13.5px] font-bold text-[#10234F]">Now managed in the Payment Gateway console</p>
            <p className="mt-0.5 text-[11.5px] leading-relaxed text-[#5A6B84]">
              Provider adapter statuses (“awaiting adapter”), the dormant auto-settle scaffold, gateway webhook
              deliveries, payout rails and the Payments &amp; PSP settings all live on one page now —
              <span className="font-semibold"> Finance → Payment Gateway</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigate("payment-gateway")}
            className="flex h-10 shrink-0 items-center gap-2 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-4 text-[12.5px] font-bold text-white shadow-[0_4px_12px_rgba(0,196,180,0.3)] transition-transform hover:scale-[1.02]"
          >
            <Webhook className="h-4 w-4" aria-hidden /> Open Payment Gateway
          </button>
        </div>
      </SectionCard>
    </div>
  );
}

/* =================================================================== */
/* TAB 4 — REPORTS & EXPORTS                                            */
/* =================================================================== */

function ReportsTab() {
  const [days, setDays] = useState("90");
  const analytics = useApi<CommissionAnalyticsData>(`/api/admin/commission/analytics?days=${days}`);
  const revenue = useApi<RevenueSummaryData>(`/api/admin/pricing/revenue-summary?days=${days}`);
  const [exporting, setExporting] = useState(false);

  const createExport = async (d: number) => {
    setExporting(true);
    try {
      const body: ExportCreateBody = { days: d };
      const res = await apiSend<ExportCreateData>("/api/admin/commission/exports", "POST", body);
      const href = URL.createObjectURL(new Blob([res.csv], { type: "text/csv" }));
      const a = document.createElement("a");
      a.href = href;
      a.download = `NOMOFEE-commission-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
      toast.success("Commission export created", { description: `${res.export.lineCount} rows · ${formatMinor(res.export.totalMinor)} commission` });
      void analytics.refetch();
    } catch (e) {
      toast.error("Export failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setExporting(false);
    }
  };

  const downloadHistory = async (row: ExportsData) => {
    try {
      const res = await fetch(apiUrl(`/api/admin/commission/exports/${row.id}/download`), { cache: "no-store", headers: authHeaders() });
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const blob = await res.blob();
      const href = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = href;
      a.download = `NOMOFEE-commission-${row.periodFrom.slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(href);
    } catch (e) {
      toast.error("Download failed", { description: e instanceof Error ? e.message : String(e) });
    }
  };

  if (analytics.error) {
    return <ErrorBanner message={analytics.error} onRetry={() => void analytics.refetch()} />;
  }
  if (analytics.loading || !analytics.data) {
    return (
      <div className="space-y-5">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          {Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-[84px]" />)}
        </div>
        <Skeleton className="h-64" />
      </div>
    );
  }

  const { summary, weekly, stores, exports } = analytics.data;
  const maxWeek = Math.max(1, ...weekly.map((w) => w.commissionMinor));
  const avgPerOrder = summary.orderCount > 0 ? Math.round(summary.commissionMinor / summary.orderCount) : 0;

  return (
    <div className="space-y-5">
      <SectionCard
        icon={BarChart3}
        iconCls="text-[#2388D8]"
        title="Commission analytics"
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Select value={days} onValueChange={setDays}>
              <SelectTrigger className="h-9 w-[130px] rounded-full" aria-label="Analytics period"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="30">Last 30 days</SelectItem>
                <SelectItem value="90">Last 90 days</SelectItem>
                <SelectItem value="365">Last 365 days</SelectItem>
              </SelectContent>
            </Select>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void createExport(Number(days))}
              className="flex h-9 items-center gap-1.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-4 text-[12px] font-bold text-white shadow-[0_4px_12px_rgba(0,196,180,0.3)] transition-all hover:shadow-[0_6px_16px_rgba(0,196,180,0.45)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {exporting ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> : <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden />}
              Export CSV
            </button>
          </div>
        }
      >
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          Ledger-truth analytics (PLATFORM:REVENUE_COMMISSION lines) — every figure reconciles with the Ledger
          Explorer.
        </p>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
          <MiniStat label="Commission (period)" value={formatMinor(summary.commissionMinor)} tone="teal" sub={`last ${analytics.data.days} days`} />
          <MiniStat label="All-time commission" value={formatMinor(summary.allTimeCommissionMinor)} sub="paid − refund reversals" />
          <MiniStat label="Gross sales (period)" value={formatMinor(summary.salesMinor)} sub="seller net + commission" />
          <MiniStat label="Effective rate" value={`${summary.effectiveRatePct}%`} tone="teal" sub="commission ÷ gross sales" />
          <MiniStat label="Paid orders (period)" value={String(summary.orderCount)} sub={summary.orderCount > 0 ? `${formatMinor(avgPerOrder)} avg commission` : "no activity"} />
        </div>

        <div className="mt-5 grid grid-cols-1 gap-5 xl:grid-cols-2">
          {/* weekly trend */}
          <div className="rounded-2xl border border-[#E6EDF4] bg-white p-3.5">
            <p className="text-[13px] font-bold text-[#10234F]">Weekly commission trend</p>
            <p className="mb-3 text-[11px] text-[#8A94A6]">Monday-based buckets from ledger lines.</p>
            {weekly.length === 0 ? (
              <EmptyState title="No commission activity" hint="Commission posts when orders are paid (T1 journal)." />
            ) : (
              <div className={cn("overflow-x-auto pb-1", SCROLL)}>
                <div className="flex h-36 min-w-[480px] items-end gap-2">
                  {weekly.map((w) => {
                    const hPct = Math.max(4, Math.round((w.commissionMinor / maxWeek) * 100));
                    return (
                      <div
                        key={w.weekStart}
                        className="flex min-w-[36px] flex-1 flex-col items-center gap-1"
                        title={`${w.weekStart} · ${formatMinor(w.commissionMinor)} · ${w.orderCount} orders`}
                      >
                        <span className="text-[9px] font-semibold tabular-nums text-[#8A94A6]">{(w.commissionMinor / 100).toFixed(0)}</span>
                        <div className="flex h-24 w-full items-end rounded-t bg-[#E6EEF6]">
                          <div className="w-full rounded-t bg-gradient-to-t from-[#00C4B4] to-[#0891B2] transition-all" style={{ height: `${hPct}%` }} />
                        </div>
                        <span className="text-[9px] tabular-nums text-[#8A94A6]">{w.weekStart.slice(5)}</span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* top stores */}
          <div className="rounded-2xl border border-[#E6EDF4] bg-white p-3.5">
            <p className="text-[13px] font-bold text-[#10234F]">Top stores by commission</p>
            <p className="mb-3 text-[11px] text-[#8A94A6]">Period aggregate per seller wallet.</p>
            {stores.length === 0 ? (
              <EmptyState title="No commission in this period" hint="Try a longer period or collect a paid order." />
            ) : (
              <div className={cn("max-h-64 overflow-y-auto", SCROLL)}>
                <table className="w-full min-w-[300px] text-left text-[13px]">
                  <thead>
                    <tr className="sticky top-0 z-10 bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                      <th className="rounded-l-lg px-3 py-2.5">Store</th>
                      <th className="px-3 py-2.5 text-center">Orders</th>
                      <th className="rounded-r-lg px-3 py-2.5 text-right">Commission</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDF2F7]">
                    {stores.map((s) => (
                      <tr key={s.walletId} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                        <td className="max-w-[220px] truncate px-3 py-2.5 font-semibold text-[#3A4A6B]">{s.storeName}</td>
                        <td className="px-3 py-2.5 text-center tabular-nums text-[#3A4A6B]">{s.orderCount}</td>
                        <td className="px-3 py-2.5 text-right font-bold tabular-nums text-[#0D9488]">{formatMinor(s.commissionMinor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </SectionCard>

      {/* revenue vs pass-through separation */}
      <SectionCard icon={Percent} iconCls="text-[#10B981]" title="Platform fee revenue vs PSP pass-through">
        {revenue.error ? (
          <ErrorBanner message={revenue.error} onRetry={() => void revenue.refetch()} />
        ) : !revenue.data ? (
          <Skeleton className="h-48" />
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <MiniStat
                label="Platform fee revenue (net)"
                value={formatMinor(revenue.data.summary.netPlatformFeeMinor)}
                tone="teal"
                sub={`gross ${formatMinor(revenue.data.summary.platformFeeRevenueMinor)} − reversals ${formatMinor(revenue.data.summary.feeReversalsMinor)}`}
              />
              <MiniStat label="PSP charges (seller-borne)" value={formatMinor(revenue.data.summary.pspChargesBookedMinor)} sub="pass-through — not platform revenue" />
              <MiniStat label="Campaign discounts granted" value={formatMinor(revenue.data.summary.campaignDiscountsMinor)} tone="amber" sub="promotional platform-fee waivers" />
            </div>
            <div className={cn("overflow-x-auto", SCROLL)}>
              <table className="w-full min-w-[440px] text-left text-[13px]">
                <thead>
                  <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                    <th className="rounded-l-lg px-3 py-2.5">Pricing version</th>
                    <th className="px-3 py-2.5">Orders priced (period)</th>
                    <th className="rounded-r-lg px-3 py-2.5 text-right">Subtotal volume</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#EDF2F7]">
                  {revenue.data.ordersByFeeVersion.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-3 py-2.5 text-center text-[12px] text-[#8A94A6]">No paid orders in the period</td>
                    </tr>
                  ) : (
                    revenue.data.ordersByFeeVersion.map((v) => (
                      <tr key={String(v.version)} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                        <td className="px-3 py-2.5 font-bold text-[#10234F]">{v.version != null ? `v${v.version}` : "legacy"}</td>
                        <td className="px-3 py-2.5 tabular-nums text-[#3A4A6B]">{v.orderCount}</td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-[#3A4A6B]">{formatMinor(v.subtotalMinor)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </SectionCard>

      {/* export history */}
      <SectionCard icon={FileSpreadsheet} iconCls="text-[#F59E0B]" title="Export history">
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          Snapshots are frozen at creation — re-downloads are byte-stable for audit.
        </p>
        {exports.length === 0 ? (
          <EmptyState title="No exports yet" hint="Create one with the Export CSV button above." />
        ) : (
          <div className={cn("max-h-80 overflow-y-auto", SCROLL)}>
            <table className="w-full min-w-[560px] text-left text-[13px]">
              <thead>
                <tr className="sticky top-0 z-10 bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                  <th className="rounded-l-lg px-3 py-2.5">Period</th>
                  <th className="px-3 py-2.5 text-center">Orders</th>
                  <th className="px-3 py-2.5 text-center">Rows</th>
                  <th className="px-3 py-2.5 text-right">Commission</th>
                  <th className="px-3 py-2.5 text-right">Created</th>
                  <th className="rounded-r-lg px-3 py-2.5 text-right">File</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF2F7]">
                {exports.map((x) => (
                  <tr key={x.id} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                    <td className="px-3 py-2.5 text-[12px] tabular-nums text-[#3A4A6B]">{x.periodFrom.slice(0, 10)} → {x.periodTo.slice(0, 10)}</td>
                    <td className="px-3 py-2.5 text-center tabular-nums text-[#3A4A6B]">{x.orderCount}</td>
                    <td className="px-3 py-2.5 text-center tabular-nums text-[#3A4A6B]">{x.lineCount}</td>
                    <td className="px-3 py-2.5 text-right font-bold tabular-nums text-[#0D9488]">{formatMinor(x.totalMinor)}</td>
                    <td className="px-3 py-2.5 text-right text-[11px] text-[#8A94A6]">{fmtDT(x.createdAt)} · {x.createdByEmail}</td>
                    <td className="px-3 py-2.5 text-right">
                      <Button size="sm" variant="outline" className="rounded-full" onClick={() => void downloadHistory(x)}>
                        <Download className="h-3.5 w-3.5" aria-hidden /> CSV
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
    </div>
  );
}

/* =================================================================== */
/* TAB 5 — LEGACY & AUDIT                                               */
/* =================================================================== */

function LegacyTab({ progressiveActive }: { progressiveActive: boolean }) {
  const { data, error, loading, refetch } = useApi<CommissionSettingsData>("/api/admin/commission/settings");
  const [holdDays, setHoldDays] = useState<string | null>(null);
  const [releaseRule, setReleaseRule] = useState<string | null>(null);
  const [graceDays, setGraceDays] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (data && holdDays == null) {
      setHoldDays(String(data.payoutHoldDays));
      setReleaseRule(data.holdReleaseRule);
      setGraceDays(String(data.graceDaysAfterDelivered));
    }
  }, [data, holdDays]);

  const dirty =
    data != null &&
    holdDays != null &&
    releaseRule != null &&
    graceDays != null &&
    (Number(holdDays) !== data.payoutHoldDays || releaseRule !== data.holdReleaseRule || Number(graceDays) !== data.graceDaysAfterDelivered);

  const save = async () => {
    if (!data || holdDays == null || releaseRule == null || graceDays == null) return;
    setSaving(true);
    try {
      // Read-modify-write: the rate fields are preserved VERBATIM from the
      // stored row — the unified console never edits the legacy rates.
      const body: CommissionSettingsPutBody = {
        defaultPercent: data.defaultPercent,
        fixedFeeMinor: data.fixedFeeMinor,
        minCommissionMinor: data.minCommissionMinor,
        appliesToShipping: data.appliesToShipping,
        basePriceRule: data.basePriceRule as CommissionSettingsPutBody["basePriceRule"],
        payoutHoldDays: Number(holdDays),
        holdReleaseRule: releaseRule as CommissionSettingsPutBody["holdReleaseRule"],
        graceDaysAfterDelivered: Number(graceDays),
      };
      await apiSend<CommissionSettingsPutData>("/api/admin/commission/settings", "PUT", body);
      toast.success("Settlement policy saved", { description: "Audited server-side; applies to orders paid from now on." });
      setConfirmOpen(false);
      void refetch();
    } catch (e) {
      toast.error("Save failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  if (error) {
    return <ErrorBanner message={error} onRetry={() => void refetch()} />;
  }
  if (loading || !data || holdDays == null || releaseRule == null || graceDays == null) {
    return (
      <div className="space-y-5">
        <Skeleton className="h-24" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <SoftBanner
        tone={progressiveActive ? "amber" : "red"}
        icon={Archive}
        title={progressiveActive ? "Legacy commission chain — dormant rollback fallback" : "Legacy commission chain — CURRENTLY PRICING NEW ORDORS"}
        action={<StatusPill tone={progressiveActive ? "green" : "red"}>{progressiveActive ? "dormant" : "active"}</StatusPill>}
      >
        {progressiveActive
          ? "A progressive config is active, so the legacy percent/fixed rates below no longer price anything. They are preserved as the documented ROLLBACK path (they become live again only if every progressive config is deactivated) and as historical record. Settlement policy fields remain ACTIVE in both modes."
          : "No progressive config is active — the legacy rates below are the live fee engine for new orders until a progressive version is activated. All historical records remain preserved."}
      </SoftBanner>

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.18fr)]">
        <div className="space-y-5">
          <SectionCard icon={Archive} iconCls="text-[#8A94A6]" title="Legacy settings — historical (read-only)">
            <div className="space-y-2.5">
              {[
                { label: "Default commission %", value: `${data.defaultPercent}%`, note: "Legacy percent rate" },
                { label: "Fixed fee per order", value: rm2(data.fixedFeeMinor), note: "Legacy fixed component" },
                { label: "Min commission per order", value: rm2(data.minCommissionMinor), note: "Legacy floor (superseded by the progressive minimum)" },
                { label: "Commission applies to shipping", value: data.appliesToShipping ? "Yes" : "No", note: "Legacy base rule" },
                { label: "Base price rule", value: data.basePriceRule === "paid_price" ? "Paid price (after discounts)" : "List price (before discounts)", note: "Legacy base rule" },
              ].map((r) => (
                <div key={r.label} className="flex items-center justify-between gap-3 rounded-xl border border-[#E6EDF4] bg-[#F7FAFD] px-3.5 py-2.5">
                  <div className="min-w-0">
                    <p className="text-[12.5px] font-bold text-[#10234F]">{r.label}</p>
                    <p className="text-[11px] text-[#8A94A6]">{r.note}</p>
                  </div>
                  <span className="shrink-0 text-[13.5px] font-bold tabular-nums text-[#41556F]">{r.value}</span>
                </div>
              ))}
            </div>
            <p className="mt-3 text-[11.5px] leading-relaxed text-[#8A94A6]">
              These values are preserved exactly as they were — the unified console does not edit legacy rates.
              Resolution order when the chain is live: fee holiday → product → category → seller → global.
            </p>
          </SectionCard>

          <SectionCard icon={CalendarClock} iconCls="text-[#2388D8]" title="Settlement policy — ACTIVE in both modes"
            actions={
              <Button size="sm" className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" disabled={!dirty} onClick={() => setConfirmOpen(true)}>
                {dirty ? "Save changes…" : "Saved"}
              </Button>
            }>
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="pf-hold-days" className="text-[11px] font-bold uppercase tracking-wide text-[#8A94A6]">Payout hold days</Label>
                  <Input
                    id="pf-hold-days"
                    inputMode="numeric"
                    className="h-11 rounded-xl"
                    value={holdDays}
                    onChange={(e) => setHoldDays(e.target.value)}
                  />
                  <p className="text-[11px] leading-snug text-[#8A94A6]">
                    Seller payouts mature this many days after payment. Resolved at payment-confirmation time and
                    frozen on the ledger line.
                  </p>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="pf-grace-days" className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wide text-[#8A94A6]">
                    Grace days after delivered
                    <span className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[9.5px] font-extrabold text-[#B45309]">NOT ENFORCED</span>
                  </Label>
                  <Input
                    id="pf-grace-days"
                    inputMode="numeric"
                    className="h-11 rounded-xl"
                    value={graceDays}
                    onChange={(e) => setGraceDays(e.target.value)}
                  />
                  <p className="text-[11px] leading-snug text-[#8A94A6]">
                    Delivered orders auto-confirm receipt after a fixed 14-day window, then complete 30 days after
                    receipt (immediately on buyer rating) — stored for future use.
                  </p>
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-[11px] font-bold uppercase tracking-wide text-[#8A94A6]">
                  <span className="inline-flex items-center gap-1.5">
                    Hold release rule
                    <span className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[9.5px] font-extrabold text-[#B45309]">DAYS AFTER DELIVERY: NOT ENFORCED</span>
                  </span>
                </Label>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {["days_after_paid", "days_after_delivered"].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setReleaseRule(v)}
                      aria-pressed={releaseRule === v}
                      className={cn(
                        "min-h-[44px] rounded-xl border px-3 text-left text-[12.5px] font-semibold transition-colors",
                        releaseRule === v
                          ? "border-[#00C4B4] bg-[#DDFBF4] text-[#0D9488]"
                          : "border-[#E6EDF4] bg-white text-[#5A6B84] hover:bg-[#F7FAFD]"
                      )}
                    >
                      {v === "days_after_paid" ? "Days after payment" : "Days after delivery"}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] leading-snug text-[#8A94A6]">
                  Holds currently release a fixed number of days after <span className="font-semibold">payment</span> —
                  “days after delivery” is stored for future use only.
                </p>
              </div>
            </div>
          </SectionCard>
        </div>

        <div className="space-y-5">
          <SectionCard icon={Sliders} iconCls="text-[#F59E0B]" title="Overrides — legacy chain">
            <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
              Per category / seller / product legacy rates. While a progressive config is active these rate fields
              price nothing — but <span className="font-semibold">hold-days overrides remain effective</span> in both
              modes, and the whole set becomes live again on rollback. Kept fully manageable for that reason.
            </p>
            <OverridesView embedded />
          </SectionCard>

          <SectionCard icon={FlaskConical} iconCls="text-[#8A94A6]" title="Fee simulator — full resolution trace">
            <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
              Pure what-if tool with category/seller resolution — nothing is persisted. Shows which rule chain
              (progressive or legacy) would price a hypothetical line.
            </p>
            <SimulatorView embedded />
          </SectionCard>
        </div>
      </div>

      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={(o) => {
          if (!saving) setConfirmOpen(o);
        }}
        title="Confirm settlement policy change"
        description="Changed values apply to orders paid from now on. The save is audited server-side; legacy rate fields are preserved unchanged."
        confirmLabel={saving ? "Saving…" : "Save policy"}
        loading={saving}
        onConfirm={() => void save()}
      >
        <div className="grid grid-cols-3 gap-2 text-center text-[12px]">
          <div className="rounded-lg bg-muted/50 p-2">
            <p className="text-[10px] font-semibold uppercase text-muted-foreground">Payout hold</p>
            <p className="font-bold tabular-nums">{data.payoutHoldDays}d → {holdDays}d</p>
          </div>
          <div className="rounded-lg bg-muted/50 p-2">
            <p className="text-[10px] font-semibold uppercase text-muted-foreground">Release rule</p>
            <p className="font-bold">{releaseRule?.replace(/_/g, " ")}</p>
          </div>
          <div className="rounded-lg bg-muted/50 p-2">
            <p className="text-[10px] font-semibold uppercase text-muted-foreground">Grace days</p>
            <p className="font-bold tabular-nums">{data.graceDaysAfterDelivered}d → {graceDays}d</p>
          </div>
        </div>
      </ConfirmDialog>
    </div>
  );
}

/* =================================================================== */
/* SHELL                                                                */
/* =================================================================== */

export function PlatformFeesView({ nav }: { nav: AdminNav }) {
  const [tab, setTab] = useState("structure");
  const configs = useApi<FeeConfigsData>("/api/admin/fee-configs");
  const revenue = useApi<RevenueSummaryData>("/api/admin/pricing/revenue-summary?days=90");
  const [checkedAt, setCheckedAt] = useState<string | null>(null);

  useEffect(() => {
    if (configs.data) setCheckedAt(new Date().toISOString());
  }, [configs.data]);

  const activeConfig = useMemo(
    () => configs.data?.configs.find((c) => c.isActive) ?? null,
    [configs.data]
  );
  const ordersBy = useMemo(
    () => new Map((configs.data?.ordersByVersion ?? []).map((v) => [v.version, v.orderCount])),
    [configs.data]
  );

  const refreshAll = () => {
    void configs.refetch();
    void revenue.refetch();
  };

  const stages = activeConfig?.stages ?? [];
  const effAt500 = stages.length > 0 ? effectiveFeeBps(rawProgressiveFeeMinor(50000, stages), 50000) : null;

  const summaryItem = (icon: React.ReactNode, label: string, value: React.ReactNode, valueCls?: string) => (
    <div className="flex min-w-[150px] flex-1 items-center gap-3 px-4 py-1.5">
      {icon}
      <div className="min-w-0">
        <p className="text-[11.5px] text-[#8A94A6]">{label}</p>
        <p className={cn("truncate text-[15.5px] font-bold text-[#10234F]", valueCls)}>{value}</p>
      </div>
    </div>
  );

  return (
    <div className="mx-auto w-full max-w-[1360px] space-y-5">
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
                <Percent className="h-7 w-7 text-[#14B8A6]" />
              </div>
              <div className="min-w-0">
                <h1 className="text-[20px] font-extrabold leading-tight tracking-tight text-[#10234F] sm:text-[27px]">
                  Platform Fees
                </h1>
                <p className="mt-0.5 text-[12px] text-[#6B7A94] sm:text-[13px]">
                  One authoritative fee engine — progressive pricing, campaigns, PSP cost separation and financial reporting.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {activeConfig ? (
                <span className="flex h-9 items-center gap-2 rounded-full bg-[#DCF5E3] px-3.5" title={`Active since ${fmtDT(activeConfig.effectiveFrom)}`}>
                  <span className="relative flex h-2.5 w-2.5">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
                    <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#22C55E]" />
                  </span>
                  <span className="text-[13px] font-semibold text-[#1E9E50]">Progressive · v{activeConfig.version}</span>
                </span>
              ) : (
                <span className="flex h-9 items-center gap-2 rounded-full bg-[#FEF3C7] px-3.5">
                  <span className="h-2.5 w-2.5 rounded-full bg-[#F59E0B]" />
                  <span className="text-[13px] font-semibold text-[#B45309]">Legacy fallback</span>
                </span>
              )}
              <div aria-hidden className="hidden h-8 w-px bg-[#D7E1EC] sm:block" />
              <div className="hidden text-right sm:block">
                <p className="text-[11px] text-[#8A94A6]">Last Updated</p>
                <p className="text-[13px] font-semibold text-[#2A3550]">{checkedAt ? fmtDT(checkedAt) : "—"}</p>
              </div>
              <button
                type="button"
                onClick={refreshAll}
                disabled={configs.loading}
                className="flex h-11 items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-5 text-[13.5px] font-semibold text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.10)] transition-shadow hover:shadow-[0_4px_12px_rgba(20,50,100,0.16)] disabled:opacity-60"
              >
                <RefreshCw className={cn("h-4 w-4 text-[#2388D8]", configs.loading && "animate-spin")} aria-hidden />
                Refresh
              </button>
            </div>
          </header>

          {/* -------------------------- SUMMARY BAR -------------------------- */}
          <div className={cn(CARD, "flex flex-wrap items-center gap-y-2 px-2 py-3 sm:px-3")}>
            {summaryItem(
              <Layers className="h-[22px] w-[22px] shrink-0 text-[#10B981]" aria-hidden />,
              "Active pricing",
              activeConfig ? `v${activeConfig.version} · ${activeConfig.name}` : "Legacy fallback",
              activeConfig ? undefined : "text-[#B45309]"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <LockKeyhole className="h-[22px] w-[22px] shrink-0 text-[#B45309]" aria-hidden />,
              "Minimum fee",
              activeConfig ? rm2(activeConfig.minFeeMinor) : "—"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <Percent className="h-[22px] w-[22px] shrink-0 text-[#2388D8]" aria-hidden />,
              "Stages",
              stages.length > 0 ? stagePhrase(stages) : "—"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <CheckCircle2 className="h-[22px] w-[22px] shrink-0 text-[#22C55E]" aria-hidden />,
              "Orders priced (this version)",
              String(activeConfig ? ordersBy.get(activeConfig.version) ?? 0 : 0)
            )}
            <div className="flex min-w-[210px] flex-1 justify-end px-2">
              <a
                href="#nmf-structure"
                onClick={() => setTab("structure")}
                className="flex h-12 items-center gap-2.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] pl-2.5 pr-4 text-white shadow-[0_6px_16px_rgba(0,196,180,0.35)] transition-transform hover:scale-[1.02]"
                aria-label="Manage the fee structure"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/25">
                  <Zap className="h-[18px] w-[18px]" aria-hidden />
                </span>
                <span className="text-[14.5px] font-bold">Manage structure</span>
                <ChevronRight className="h-4 w-4" aria-hidden />
              </a>
            </div>
          </div>

          {/* Legacy fallback warning (only when no progressive config is active). */}
          {!activeConfig && !configs.loading && configs.data ? (
            <ErrorBanner
              message="No progressive pricing config is active — the legacy commission chain is pricing new orders. Activate a version to restore the authoritative engine."
              onRetry={refreshAll}
            />
          ) : null}
        </div>
      </div>

      {/* ============================ TABS ============================ */}
      <Tabs value={tab} onValueChange={setTab} className="space-y-5">
        <TabsList
          aria-label="Platform fees sections"
          className="h-auto w-full justify-start gap-1 overflow-x-auto rounded-full border border-[#DCEAF3] bg-white p-1.5 sm:w-auto"
        >
          <TabsTrigger value="structure" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Layers className="h-4 w-4" aria-hidden /> Fee Structure
          </TabsTrigger>
          <TabsTrigger value="campaigns" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Sparkles className="h-4 w-4" aria-hidden /> Campaigns
          </TabsTrigger>
          <TabsTrigger value="psp" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Banknote className="h-4 w-4" aria-hidden /> PSP Fees
          </TabsTrigger>
          <TabsTrigger value="reports" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <BarChart3 className="h-4 w-4" aria-hidden /> Reports &amp; Exports
          </TabsTrigger>
          <TabsTrigger value="legacy" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Archive className="h-4 w-4" aria-hidden /> Legacy &amp; Audit
          </TabsTrigger>
        </TabsList>

        <TabsContent value="structure" className="mt-0">
          <StructureTab
            configsData={configs.data}
            configsError={configs.error ?? null}
            configsLoading={configs.loading}
            refetchConfigs={() => void configs.refetch()}
            activeConfig={activeConfig}
          />
        </TabsContent>
        <TabsContent value="campaigns" className="mt-0">
          <CampaignsTab />
        </TabsContent>
        <TabsContent value="psp" className="mt-0">
          <PspTab navigate={nav.navigate} />
        </TabsContent>
        <TabsContent value="reports" className="mt-0">
          <ReportsTab />
        </TabsContent>
        <TabsContent value="legacy" className="mt-0">
          <LegacyTab progressiveActive={activeConfig != null} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
