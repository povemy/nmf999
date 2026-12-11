"use client";

// ============================================================================
// ADMIN PAYMENT GATEWAY — the PSP operations console (2026-12-11).
// ----------------------------------------------------------------------------
// One dedicated surface for everything gateway/PSP (previously scattered):
//   • "Awaiting adapter" statuses lived in Platform Fees → PSP Fees tab
//   • The Payments & PSP settings group lived in Settings (mostly read-only)
//
// Now, in the Update Center design language, five tabs:
//   1. Gateway Status    — Option B model, checkout methods (F-14 single
//                          source), provider adapter registry, environment &
//                          rails, recent gateway activity, webhook deliveries
//   2. Adapter Credentials — the PSP onboarding vault: per-provider staged
//                          key sets (AES-256-GCM at rest, masked display),
//                          the connection workflow explainer. Superadmin-only
//                          writes with password re-auth (psp-credentials API)
//   3. Split Settlement  — dormant scaffold state (moved from Platform Fees):
//                          auto-settle gate, webhook endpoint, last gateway
//                          settlement, provider candidates
//   4. Payout Rails      — payout execution mode (manual today), payout batch
//                          counts, the payout lifecycle reference
//   5. Rails & Settings  — the gateway rail Setting keys (psp.mock.enabled,
//                          psp.mock.refund.behavior, psp.payouts.mode,
//                          payments.providers) — moved here from Settings →
//                          Payments & PSP; superadmin-only editing
//
// HONESTY RULES honored (same as the underlying libs):
//   • no invented PSP features — statuses reflect the real adapter registry
//     (lib/psp.ts PSP_SPLIT_CANDIDATES) and env-key PRESENCE, never values
//   • auto-settle cannot be enabled without a production adapter (server 409
//     PSP_ADAPTER_REQUIRED — the toggle cannot fake a settlement)
//   • every write goes through the existing capped endpoints; this view adds
//     no new money paths
// ============================================================================

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Activity,
  ArrowRight,
  Banknote,
  CheckCircle2,
  ChevronRight,
  CircleCheck,
  CreditCard,
  Eye,
  EyeOff,
  FileKey2,
  Info,
  KeyRound,
  Landmark,
  LockKeyhole,
  Radio,
  RefreshCw,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Trash2,
  Wallet,
  Webhook,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { useApp } from "@/lib/app-store";
import { roleHasCap } from "@/lib/admin-caps";
import { validateSettingValue, type SettingMeta } from "@/lib/settings-registry";
import { PSP_CREDENTIAL_PROVIDERS, type PspCredentialProviderMeta } from "@/lib/psp-credential-fields";
import { apiSend, useApi } from "./use-api";
import { ConfirmDialog, EmptyState, fmtDT, timeAgo } from "./ui-bits";
import type { AdminNav } from "./nav";
import type {
  AdminSettingsPutRow,
  AdminSettingsRow,
  PaymentGatewayData,
  PspCredentialRowDto,
  PspCredentialsPutData,
  PspSettingsPutData,
  SettingsPutBody,
} from "@/lib/types/api-contract";

/* ------------------------------------------------------------------ types */

/** Settings row with the registry meta re-typed (same pattern as system.tsx). */
type SettingRow = Omit<AdminSettingsRow, "meta"> & { meta: SettingMeta };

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
  id,
}: {
  icon: React.ComponentType<{ className?: string }>;
  iconCls?: string;
  title: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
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
      <div className="mt-4 flex-1">{children}</div>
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
        <linearGradient id="pgw-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#14B8A6" />
          <stop offset="100%" stopColor="#0D9488" />
        </linearGradient>
      </defs>
      <path d="M11 34V19a11 11 0 0 1 22 0v15" fill="none" stroke="url(#pgw-logo-g)" strokeWidth="6.5" strokeLinecap="round" />
      <circle cx="17" cy="39.5" r="2.1" fill="#14B8A6" />
      <circle cx="24" cy="39.5" r="2.1" fill="#84CC16" />
    </svg>
  );
}

function MiniStat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "teal" | "amber" | "red" | "slate" }) {
  return (
    <div className="rounded-xl border border-[#E6EDF4] bg-white px-3 py-2.5">
      <p className="text-[10.5px] font-bold uppercase tracking-wide text-[#8A94A6]">{label}</p>
      <p className={cn(
        "mt-1 text-[15px] font-bold tabular-nums text-[#10234F] sm:text-[17px]",
        tone === "teal" && "text-[#0D9488]",
        tone === "amber" && "text-[#B45309]",
        tone === "red" && "text-[#DC2626]"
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

/** Official Stripe "S" brand mark (single-path vector via Simple Icons). */
function StripeMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
      <path d="M13.976 9.15c-2.172-.806-3.356-1.426-3.356-2.409 0-.831.683-1.305 1.901-1.305 2.227 0 4.515.858 6.09 1.631l.89-5.494C18.252.975 15.697 0 12.165 0 9.667 0 7.589.654 6.104 1.872 4.56 3.147 3.757 4.992 3.757 7.218c0 4.039 2.467 5.76 6.476 7.219 2.585.92 3.445 1.574 3.445 2.583 0 .98-.84 1.545-2.354 1.545-1.875 0-4.965-.921-6.99-2.109l-.9 5.555C5.175 22.99 8.385 24 11.714 24c2.641 0 4.843-.624 6.328-1.813 1.664-1.305 2.525-3.236 2.525-5.732 0-4.128-2.524-5.851-6.594-7.305h.003z" />
    </svg>
  );
}

/** Brand tiles for the PSP Availability switches (Adapter Credentials tab).
 *  Official marks where the brand publishes one: Stripe (Simple Icons vector),
 *  Curlec (their site favicon — verified against the Razorpay Curlec wordmark),
 *  iPay88 (official orange badge). NomoPay is the native checkout and rides the
 *  Lucide wallet glyph on turquoise per the design language. */
type PspBrandTile =
  | { kind: "component"; Component: React.ComponentType<{ className?: string }>; tileCls: string }
  | { kind: "img"; src: string; tileCls: string; imgCls: string };

const PSP_AVAILABILITY_ICONS: Record<string, PspBrandTile> = {
  mock: { kind: "component", Component: Wallet, tileCls: "bg-[#00B894] text-white" },
  stripe_my: { kind: "component", Component: StripeMark, tileCls: "bg-[#635BFF] text-white" },
  curlec: { kind: "img", src: "/brand/curlec-mark.png", tileCls: "bg-[#E8EEF6]", imgCls: "size-7" },
  ipay88: { kind: "img", src: "/brand/ipay88-mark.png", tileCls: "bg-[#FF6600]", imgCls: "h-full w-full object-cover" },
};
const PSP_AVAILABILITY_ICON_FALLBACK: PspBrandTile = { kind: "component", Component: Landmark, tileCls: "bg-[#E6EDF4] text-[#5A6B84]" };

/* --------------------------------------------------------------- helpers */

const rm2 = (minor: number): string => `RM${(minor / 100).toFixed(2)}`;

/** PaymentGroup status → pill tone (succeeded/expired/failed/requires_payment). */
function groupStatusTone(status: string): "green" | "slate" | "red" | "amber" {
  if (status === "succeeded") return "green";
  if (status === "failed") return "red";
  if (status === "expired") return "slate";
  return "amber";
}

/** Client-side JSON parse with fallback (mirrors parseMaybeJson). */
function parseVal<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/* =================================================================== */
/* TAB 1 — GATEWAY STATUS                                               */
/* =================================================================== */

function GatewayStatusTab({ data, navigate }: { data: PaymentGatewayData; navigate: AdminNav["navigate"] }) {
  const sandbox = data.environment.nodeEnv !== "production";
  const ev = data.environment;

  return (
    <div className="space-y-5">
      <SoftBanner tone="blue" icon={CreditCard} title="Option B — the licensed-PSP split model">
        Buyers pay <span className="font-semibold">once per checkout</span> → a licensed Payment Service Provider (production candidates:
        Stripe Malaysia + Connect, Curlec, iPay88) collects the funds, deducts NOMOFEE&apos;s commission at payment time and settles each
        seller their share. NOMOFEE <span className="font-semibold">never takes custody of buyer funds</span> — the platform stays outside
        BNM merchant-acquiring licensing scope. In this environment the sandbox mock provider simulates those rails end-to-end.
      </SoftBanner>

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1.18fr)_minmax(0,1fr)]">
        {/* ---------------- left column ---------------- */}
        <div className="space-y-5">
          <SectionCard icon={CreditCard} iconCls="text-[#2388D8]" title="Checkout methods — what buyers see"
            actions={
              <StatusPill tone={data.buyerVisibleMethods.length === 0 ? "red" : "green"}>
                {data.buyerVisibleMethods.length} of {data.checkoutMethods.length} live
              </StatusPill>
            }>
            <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
              The F-14 single source (<span className="font-mono text-[11.5px]">lib/payment-methods.ts</span>): one catalog both the checkout
              UI and the server validate against — the two can never drift. Runtime exposure is switched per PSP in PSP Availability on the
              Adapter Credentials tab: a switched-off PSP hides its methods from buyer checkout and the create route rejects them
              (<span className="font-mono text-[11.5px]">PROVIDER_DISABLED</span>).
            </p>
            <table className="w-full table-fixed text-left text-[12px]">
              <thead>
                <tr className="bg-[#EEF3F8] text-[10px] font-bold uppercase tracking-wide text-[#5A6B84]">
                  <th className="w-[34%] rounded-l-lg px-2 py-2">Method (buyer-facing)</th>
                  <th className="w-[26%] px-2 py-2">Provider id</th>
                  <th className="w-[21%] px-2 py-2">Routed PSP</th>
                  <th className="w-[19%] rounded-r-lg px-2 py-2 text-center">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF2F7]">
                {data.checkoutMethods.map((m) => (
                  <tr key={m.id} className={cn("bg-white transition-colors hover:bg-[#F7FAFD]", !m.buyerVisible && "opacity-70")}>
                    <td className="break-words px-2 py-2 text-[12px] font-semibold text-[#3A4A6B]">{m.label}</td>
                    <td className="break-all px-2 py-2 font-mono text-[10.5px] text-[#8A94A6]">{m.id}</td>
                    <td className="break-all px-2 py-2 font-mono text-[10.5px] text-[#0D9488]">{m.psp}</td>
                    <td className="px-2 py-2 text-center">
                      {m.buyerVisible ? <StatusPill tone="green">live</StatusPill> : <StatusPill tone="amber">hidden</StatusPill>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </SectionCard>

          <SectionCard icon={Activity} iconCls="text-[#10B981]" title="Recent gateway activity"
            actions={<span className="text-[11px] text-[#8A94A6]">last 8 payment groups</span>}>
            {data.activity.groups.length === 0 ? (
              <EmptyState title="No payment groups yet" hint="Each buyer checkout creates one payment group — one PSP charge covering the per-seller orders." />
            ) : (
              <div className={cn("overflow-x-auto", SCROLL)}>
                <table className="w-full min-w-[560px] text-left text-[13px]">
                  <thead>
                    <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                      <th className="rounded-l-lg px-3 py-2.5">Group ref</th>
                      <th className="px-3 py-2.5">Provider</th>
                      <th className="px-3 py-2.5">Status</th>
                      <th className="px-3 py-2.5 text-right">Total</th>
                      <th className="rounded-r-lg px-3 py-2.5 text-right">Paid at</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#EDF2F7]">
                    {data.activity.groups.map((g) => (
                      <tr key={g.ref} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                        <td className="px-3 py-2.5 font-mono text-[11.5px] text-[#3A4A6B]">{g.ref}</td>
                        <td className="px-3 py-2.5 text-[11.5px] text-[#5A6B84]">{g.provider}</td>
                        <td className="px-3 py-2.5"><StatusPill tone={groupStatusTone(g.status)}>{g.status.replace(/_/g, " ")}</StatusPill></td>
                        <td className="px-3 py-2.5 text-right font-semibold tabular-nums text-[#10234F]">
                          {rm2(g.totalMinor)}
                          {g.pspFeeMinor != null ? <span className="block text-[10.5px] font-normal text-[#8A94A6]">PSP fee {rm2(g.pspFeeMinor)}</span> : null}
                        </td>
                        <td className="px-3 py-2.5 text-right text-[11.5px] text-[#5A6B84]">{g.paidAt ? fmtDT(g.paidAt) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </SectionCard>
        </div>

        {/* ---------------- right column ---------------- */}
        <div className="space-y-5">
          <SectionCard icon={Radio} iconCls="text-[#F59E0B]" title="Environment & rails">
            <div className="grid grid-cols-2 gap-3">
              <MiniStat label="Environment" value={sandbox ? "Sandbox" : "Production"} tone={sandbox ? "teal" : "amber"} sub={`NODE_ENV = ${ev.nodeEnv}`} />
              <MiniStat label="Mock rails" value={ev.mockRailsAllowed ? "Allowed" : "Denied"} tone={ev.mockRailsAllowed ? "teal" : "red"}
                sub={ev.mockRailsAllowed ? "simulate endpoints reachable" : "simulate endpoints refused"} />
              <MiniStat label="Setting psp.mock.enabled" value={ev.mockEnabledSetting == null ? "absent" : ev.mockEnabledSetting ? "true" : "false"}
                tone={ev.mockEnabledSetting === false ? "amber" : "slate"} sub="fail-closed in production" />
              <MiniStat label="Last gateway event" value={data.webhooks.lastEventAt ? timeAgo(data.webhooks.lastEventAt) : "—"} sub={data.webhooks.lastEventAt ? fmtDT(data.webhooks.lastEventAt) : "no deliveries logged"} />
            </div>
            <p className="mt-3 text-[11px] leading-relaxed text-[#8A94A6]">
              Production guard (F-13/F-27): the payment-simulate rails are denied unless an operator explicitly wrote
              <span className="font-mono"> psp.mock.enabled = true</span> — and re-enabling them at runtime in production is blocked
              (deploy-time control). The gate lives in <span className="font-mono">lib/psp.ts mockPspAllowed()</span>.
            </p>
          </SectionCard>

          <SectionCard icon={Webhook} iconCls="text-[#2388D8]" title="Inbound webhook deliveries">
            <p className="mb-3 text-[11.5px] leading-relaxed text-[#5A6B84]">
              Every event a PSP pushes to <span className="font-mono text-[10.5px]">/api/webhooks/payments/*</span> is logged here with its signature check before anything moves — in this sandbox the NomoPay mock rails are the sender.
            </p>
            <div className="grid grid-cols-3 gap-3">
              <MiniStat label="Processed" value={String(data.webhooks.totalProcessed)} tone="teal" />
              <MiniStat label="Pending" value={String(data.webhooks.totalPending)} tone={data.webhooks.totalPending > 0 ? "amber" : "slate"} />
              <MiniStat label="Rejected" value={String(data.webhooks.totalRejected)} tone={data.webhooks.totalRejected > 0 ? "red" : "slate"} />
            </div>
            <ul className="mt-3 space-y-1.5 text-[11px] leading-relaxed text-[#5A6B84]">
              <li className="flex items-start gap-2">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[#0D9488]" />
                <span><span className="font-semibold text-[#3A4A6B]">Processed</span> — signature verified and the event applied: payment/payout state moved.</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[#D97706]" />
                <span><span className="font-semibold text-[#3A4A6B]">Pending</span> — verified but not yet applied; the ops sweep replays these after 1 hour.</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-[#DC2626]" />
                <span><span className="font-semibold text-[#3A4A6B]">Rejected</span> — bad or stale signature; dropped for security, kept for audit only.</span>
              </li>
            </ul>
            {data.webhooks.recent.length === 0 ? (
              <p className="mt-3 text-[12px] text-[#8A94A6]">No provider webhooks logged yet.</p>
            ) : (
              <ul className="mt-3 space-y-1.5">
                {data.webhooks.recent.map((w, i) => (
                  <li key={`${w.providerRef}-${i}`} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#E6EDF4] bg-[#F7FAFD] px-3 py-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={cn(
                        "rounded-full px-2 py-0.5 text-[10px] font-bold",
                        w.eventType.includes("succeeded") ? "bg-[#DDFBF4] text-[#0D9488]" : "bg-[#FEF3C7] text-[#B45309]"
                      )}>{w.eventType}</span>
                      <span className="truncate font-mono text-[11px] text-[#8A94A6]">{w.providerRef}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {w.signatureValid ? <StatusPill tone="green">signed</StatusPill> : <StatusPill tone="red">bad sig</StatusPill>}
                      {w.processed ? <StatusPill tone="blue">processed</StatusPill> : <StatusPill tone="amber">queued</StatusPill>}
                      <span className="text-[10.5px] text-[#8A94A6]">{timeAgo(w.createdAt)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
        </div>
      </div>

      {/* ---------------- full width: adapter registry ---------------- */}
      <SectionCard icon={KeyRound} iconCls="text-[#B45309]" title="Provider adapters — split settlement registry">
        <p className="mb-4 text-[12.5px] leading-relaxed text-[#41556F]">
          Every adapter plugs in behind the <span className="font-mono text-[11.5px]">PspProvider</span> interface
          (<span className="font-mono text-[11.5px]">lib/psp.ts</span>) — the production swap is config-level, and nothing else on the
          platform knows which provider executes a payment. &quot;Env keys&quot; reflects key PRESENCE only; values never leave the server.
        </p>
        <div className={cn("overflow-x-auto", SCROLL)}>
          <table className="w-full min-w-[620px] text-left text-[13px]">
            <thead>
              <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                <th className="rounded-l-lg px-3 py-2.5">Provider</th>
                <th className="px-3 py-2.5">Split capability</th>
                <th className="px-3 py-2.5 text-center">Env keys</th>
                <th className="px-3 py-2.5 text-center">Staged keys</th>
                <th className="rounded-r-lg px-3 py-2.5 text-center">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EDF2F7]">
              {data.providers.map((p) => {
                const staged = p.credentials.filter((c) => c.status === "staged");
                return (
                  <tr key={p.id} className="bg-white transition-colors hover:bg-[#F7FAFD]">
                    <td className="px-3 py-2.5 text-[#3A4A6B]">
                      <p className="font-semibold">{p.label}</p>
                      <p className="font-mono text-[11px] text-[#8A94A6]">{p.id}</p>
                    </td>
                    <td className="px-3 py-2.5 text-[11.5px] text-[#5A6B84]">{p.note}</td>
                    <td className="px-3 py-2.5 text-center text-[11.5px]">
                      {p.envConfigured == null ? <span className="text-[#8A94A6]">—</span>
                        : p.envConfigured ? <span className="font-semibold text-[#0D9488]">present</span>
                        : <span className="text-[#B45309]">not set</span>}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      {staged.length === 0 ? <span className="text-[11.5px] text-[#8A94A6]">—</span> : (
                        <div className="flex flex-wrap items-center justify-center gap-1">
                          {staged.map((c) => (
                            <span key={c.environment} className="rounded-full bg-[#FEF3C7] px-2 py-0.5 text-[10px] font-bold text-[#B45309]">
                              {c.environment} staged
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-center">
                      {p.awaitingAdapter ? (
                        <div className="flex flex-col items-center gap-1">
                          <StatusPill tone="amber">awaiting adapter</StatusPill>
                          {staged.length > 0 ? (
                            <span className="text-[10px] font-semibold text-[#0D9488]">creds staged — ready for adapter</span>
                          ) : null}
                        </div>
                      ) : p.envConfigured ? <StatusPill tone="green">sandbox active</StatusPill>
                        : <StatusPill tone="amber">awaiting adapter</StatusPill>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-[#8A94A6]">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#10B981]" aria-hidden />
          Key staging lives in the <span className="font-semibold">Adapter Credentials</span> tab (encrypted at rest, superadmin + password
          re-auth). Adapter implementation remains the code half of onboarding — the plug-in contract lives in
          <span className="font-mono"> docs/psp-readiness/11-provider-integration-contract.md</span>.
        </p>
      </SectionCard>

      <div className="flex justify-center">
        <button
          type="button"
          onClick={() => navigate("platform-fees")}
          className="flex items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-4 py-2 text-[12.5px] font-semibold text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.10)] transition-shadow hover:shadow-[0_4px_12px_rgba(20,50,100,0.16)]"
        >
          PSP cost estimates (seller-facing pricing) live in Platform Fees <ChevronRight className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}

/* =================================================================== */
/* TAB 2 — ADAPTER CREDENTIALS (the PSP onboarding vault)               */
/* =================================================================== */

/** Which (provider, environment) a dialog is operating on. */
type CredentialTarget = { provider: string; environment: "sandbox" | "live" };

/** The "stage / update credentials" dialog: registry-driven fields, secret
 *  inputs with reveal, admin password re-auth. Values are never prefilled —
 *  the server only stores and returns MASKS, so an update re-enters the full
 *  set (stated in the dialog). */
function StageCredentialDialog({
  target,
  providerMeta,
  existing,
  onOpenChange,
  onChanged,
}: {
  target: CredentialTarget | null;
  providerMeta: PspCredentialProviderMeta | null;
  /** Existing staged row for the target (may be null — first staging). */
  existing: PspCredentialRowDto | null;
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Reset the form whenever a NEW target opens (dialog remount semantics).
  useEffect(() => {
    if (target) {
      setValues({});
      setLabel(existing?.label ?? "");
      setPassword("");
      setRevealed({});
      setErr(null);
      setSaving(false);
    }
  }, [target, existing]);

  if (!target || !providerMeta) return null;

  const submit = async () => {
    setErr(null);
    for (const f of providerMeta.fields) {
      if (f.required && !(values[f.key] ?? "").trim()) {
        setErr(`'${f.label}' is required.`);
        return;
      }
    }
    if (!password) {
      setErr("Confirm with your admin password to save.");
      return;
    }
    setSaving(true);
    try {
      const res = await apiSend<PspCredentialsPutData>("/api/admin/psp-credentials", "PUT", {
        provider: target.provider,
        environment: target.environment,
        label: label.trim() === "" ? null : label.trim(),
        credentials: values,
        password,
      });
      toast.success(`${providerMeta.label} ${target.environment} credentials staged`, {
        description: `${res.row.fieldKeys.length} field${res.row.fieldKeys.length === 1 ? "" : "s"} encrypted at rest (AES-256-GCM).`,
      });
      onOpenChange(false);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={!!target} onOpenChange={(o) => { if (!saving) onOpenChange(o); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileKey2 className="h-5 w-5 text-[#B45309]" aria-hidden />
            {existing ? "Update" : "Stage"} — {providerMeta.label}
          </DialogTitle>
          <DialogDescription>
            {target.environment === "sandbox" ? "Sandbox" : "Live"} key set for <span className="font-mono">{target.provider}</span>.
            Fields come from the credential registry; secrets are encrypted (AES-256-GCM) and only ever shown masked afterwards.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {existing ? (
            <div className="rounded-xl border border-[#F3D9A4] bg-gradient-to-r from-[#FDF4E3] to-[#FEF9F0] px-3.5 py-2.5 text-[12px] leading-relaxed text-[#7A5A17]">
              A set is already staged (updated {timeAgo(existing.updatedAt)} by {existing.updatedByEmail ?? "unknown"}). Saving
              <span className="font-semibold"> replaces the whole set</span> — re-enter every field you want kept. For security the
              stored values are never displayed.
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="psp-cred-label" className="text-[12.5px] font-semibold text-[#3A4A6B]">Note (optional)</Label>
            <Input
              id="psp-cred-label"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
              placeholder="e.g. iPay88 MY merchant 00123 — sandbox"
              className="min-h-[44px] rounded-xl"
              maxLength={120}
            />
          </div>

          {providerMeta.fields.map((f) => (
            <div key={f.key} className="space-y-1.5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <Label htmlFor={`psp-cred-${f.key}`} className="text-[12.5px] font-semibold text-[#3A4A6B]">
                  {f.label}
                  {f.required ? <span className="ml-1 text-red-600" aria-hidden>*</span> : <span className="ml-1.5 text-[10.5px] font-normal text-[#8A94A6]">optional</span>}
                </Label>
                {existing?.masks[f.key] ? (
                  <span className="font-mono text-[10.5px] text-[#8A94A6]">saved: {existing.masks[f.key]}</span>
                ) : null}
              </div>
              <div className="relative">
                <Input
                  id={`psp-cred-${f.key}`}
                  type={f.kind === "secret" && !revealed[f.key] ? "password" : "text"}
                  value={values[f.key] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  placeholder={f.placeholder}
                  autoComplete="off"
                  className="min-h-[44px] rounded-xl pr-11"
                />
                {f.kind === "secret" ? (
                  <button
                    type="button"
                    aria-label={revealed[f.key] ? `Hide ${f.label}` : `Reveal ${f.label}`}
                    onClick={() => setRevealed((r) => ({ ...r, [f.key]: !r[f.key] }))}
                    className="absolute right-2 top-1/2 flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-[#8A94A6] transition-colors hover:bg-[#F0F6FA] hover:text-[#3A4A6B]"
                  >
                    {revealed[f.key] ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
                  </button>
                ) : null}
              </div>
              <p className="text-[11px] leading-relaxed text-[#8A94A6]">{f.help}</p>
            </div>
          ))}

          <div className="space-y-1.5 rounded-xl border border-[#F5C6C6] bg-[#FEF7F7] p-3">
            <Label htmlFor="psp-cred-password" className="text-[12.5px] font-semibold text-[#7A2E2E]">Confirm with your admin password</Label>
            <Input
              id="psp-cred-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Your superadmin password"
              autoComplete="current-password"
              className="min-h-[44px] rounded-xl"
            />
            <p className="text-[11px] leading-relaxed text-[#8A94A6]">
              Payment secrets are write-protected: the server re-verifies your password (audited) on every save, and the audit
              trail records field names and masks only — never values.
            </p>
          </div>

          {err ? <p className="text-xs font-medium text-red-600" role="alert">{err}</p> : null}
        </div>

        <DialogFooter>
          <Button variant="outline" className="rounded-full" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" disabled={saving} onClick={() => void submit()}>
            {saving ? "Encrypting & saving…" : existing ? "Replace key set" : "Stage key set"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AdapterCredentialsTab({ data, canEdit, onChanged }: { data: PaymentGatewayData; canEdit: boolean; onChanged: () => void }) {
  const [stageTarget, setStageTarget] = useState<CredentialTarget | null>(null);
  const [removeTarget, setRemoveTarget] = useState<CredentialTarget | null>(null);
  const [removePassword, setRemovePassword] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removeErr, setRemoveErr] = useState<string | null>(null);

  // ---- PSP availability (runtime checkout routing) ----------------------
  // One switch per PSP (Setting payments.providers.availability). Switching
  // a PSP off hides its checkout methods from buyers instantly — the buyer
  // list (/api/checkout/methods) and the create route (400 PROVIDER_DISABLED)
  // read the same setting, so the two can never drift. Availability is
  // EXPOSURE, not connection: execution still needs the adapter (in this
  // sandbox every enabled method rides the NomoPay mock rails).
  const [busyPsp, setBusyPsp] = useState<string | null>(null);
  const [pendingOff, setPendingOff] = useState<{ pspId: string; label: string; methodLabels: string[] } | null>(null);

  const methodsOf = (pspId: string) => data.checkoutMethods.filter((m) => m.psp === pspId);

  const applySwitch = async (pspId: string, next: boolean) => {
    const target = data.providers.find((p) => p.id === pspId);
    if (!target) return;
    setBusyPsp(pspId);
    try {
      const map: Record<string, boolean> = {};
      for (const p of data.providers) map[p.id] = p.enabled;
      map[pspId] = next;
      await apiSend<AdminSettingsPutRow[]>("/api/admin/settings", "PUT", {
        settings: [{ key: "payments.providers.availability", valueJson: JSON.stringify(map) }],
      } satisfies SettingsPutBody);
      const n = methodsOf(pspId).length;
      toast.success(`${target.label} switched ${next ? "on" : "off"}`, {
        description: next
          ? n === 0
            ? "No checkout methods ride it yet — they appear when its adapter ships."
            : `${n} checkout method${n === 1 ? "" : "s"} buyer-selectable again.`
          : n === 0
            ? "No checkout methods were affected."
            : `${n} checkout method${n === 1 ? "" : "s"} hidden from buyers — the create route now rejects them (PROVIDER_DISABLED).`,
      });
      onChanged();
    } catch (e) {
      toast.error("Switch failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyPsp(null);
    }
  };

  const onSwitch = (pspId: string, next: boolean) => {
    if (next || methodsOf(pspId).length === 0) {
      void applySwitch(pspId, next);
      return;
    }
    const target = data.providers.find((p) => p.id === pspId);
    if (target) setPendingOff({ pspId, label: target.label, methodLabels: methodsOf(pspId).map((m) => m.label) });
  };

  const rowsFor = (provider: string) => data.credentials.rows.filter((r) => r.provider === provider);
  const rowFor = (provider: string, environment: "sandbox" | "live") =>
    data.credentials.rows.find((r) => r.provider === provider && r.environment === environment) ?? null;
  const stagedCount = data.credentials.rows.filter((r) => r.status === "staged").length;

  const openStage = (provider: string, environment: "sandbox" | "live") => setStageTarget({ provider, environment });
  const stageMeta = stageTarget ? PSP_CREDENTIAL_PROVIDERS.find((p) => p.id === stageTarget.provider) ?? null : null;

  const submitRemove = async () => {
    if (!removeTarget) return;
    setRemoveErr(null);
    setRemoving(true);
    try {
      const qs = new URLSearchParams({ provider: removeTarget.provider, environment: removeTarget.environment, password: removePassword });
      await apiSend(`/api/admin/psp-credentials?${qs.toString()}`, "DELETE");
      toast.success("Credential set removed", { description: `${removeTarget.provider} (${removeTarget.environment}) — the encrypted row was deleted.` });
      setRemoveTarget(null);
      onChanged();
    } catch (e) {
      setRemoveErr(e instanceof Error ? e.message : "Remove failed");
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="space-y-5">
      <SoftBanner tone="blue" icon={FileKey2} title="Connecting a PSP — how onboarding works">
        <ol className="mt-1 list-decimal space-y-1 pl-4">
          <li><span className="font-semibold">Sign the contract.</span> Pick the licensed PSP (Stripe MY / Curlec / iPay88) and complete their merchant onboarding — they issue you sandbox and live credentials.</li>
          <li><span className="font-semibold">Stage the keys here.</span> Key them in yourself on this tab — never paste secrets into chat, tickets or env files by hand. They are encrypted (AES-256-GCM) the moment you save.</li>
          <li><span className="font-semibold">Adapter implementation.</span> Tell the platform team which PSP you signed with — the adapter (checkout, webhook signatures, refunds, split settlement) is a code deliverable that reads its secrets from this vault.</li>
          <li><span className="font-semibold">Sandbox test, then go live.</span> The adapter ships pointing at your staged sandbox set; after end-to-end tests you stage the live set and it goes live.</li>
        </ol>
        <p className="mt-2 text-[11.5px] text-[#41556F]">
          Staging keys does <span className="font-semibold">not</span> connect a provider by itself — the adapter is the other half. This
          page keeps both halves visible: <span className="font-semibold">{stagedCount} key set{stagedCount === 1 ? "" : "s"} staged</span> in the vault right now.
        </p>
      </SoftBanner>

      {!data.credentials.vaultConfigured ? (
        <SoftBanner tone="red" icon={ShieldAlert} title="Vault disabled on this deployment">
          <span className="font-mono text-[11.5px]">PSP_VAULT_KEY</span> is not set, so writing credentials is refused (fail-closed). Set
          the encryption key at deploy time (and rotate it periodically) — staging then unlocks automatically.
        </SoftBanner>
      ) : null}

      {!canEdit ? (
        <div className="flex items-center gap-2.5 rounded-2xl border border-[#F3D9A4] bg-gradient-to-r from-[#FDF4E3] to-[#FEF9F0] px-4 py-3">
          <LockKeyhole className="h-4.5 w-4.5 shrink-0 text-[#B45309]" aria-hidden />
          <p className="text-[12.5px] font-semibold text-[#7A5A17]">
            Read-only for your role — staging and removing credential sets need a superadmin session (settings.manage + password re-auth).
          </p>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {PSP_CREDENTIAL_PROVIDERS.map((meta) => {
          const rows = rowsFor(meta.id);
          return (
            <SectionCard
              key={meta.id}
              icon={KeyRound}
              iconCls="text-[#B45309]"
              title={meta.label}
              actions={
                <div className="flex flex-wrap items-center gap-1.5">
                  {rowFor(meta.id, "sandbox")?.status === "staged" ? <StatusPill tone="green">sandbox staged</StatusPill> : null}
                  {rowFor(meta.id, "live")?.status === "staged" ? <StatusPill tone="amber">live staged</StatusPill> : null}
                  {rows.length === 0 ? <StatusPill tone="slate">no keys staged</StatusPill> : null}
                </div>
              }
              className={meta.id === "stripe_my" ? "xl:col-span-2" : undefined}
            >
              <p className="text-[12px] leading-relaxed text-[#5A6B84]">{meta.note}.</p>
              <p className="mt-1.5 rounded-xl bg-[#F7FAFD] px-3 py-2 text-[11.5px] leading-relaxed text-[#5A6B84]">
                <span className="font-semibold text-[#10234F]">Where the keys come from:</span> {meta.onboarding}
              </p>

              {rows.length > 0 ? (
                <div className="mt-3 space-y-2">
                  {rows.map((r) => (
                    <div key={r.environment} className="rounded-xl border border-[#E6EDF4] bg-white p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className={cn(
                            "rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide",
                            r.environment === "live" ? "bg-[#FEF3C7] text-[#B45309]" : "bg-[#DDFBF4] text-[#0D9488]"
                          )}>{r.environment}</span>
                          {r.status === "disabled" ? <StatusPill tone="slate">disabled</StatusPill> : null}
                          {r.label ? <span className="text-[11.5px] italic text-[#5A6B84]">“{r.label}”</span> : null}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {canEdit ? (
                            <>
                              <Button size="sm" variant="outline" className="h-8 rounded-full px-3 text-[11.5px]" onClick={() => openStage(meta.id, r.environment)}>Update</Button>
                              <Button
                                size="sm"
                                variant="outline"
                                className="h-8 rounded-full px-3 text-[11.5px] text-red-600 hover:bg-red-50 hover:text-red-700"
                                onClick={() => { setRemovePassword(""); setRemoveErr(null); setRemoveTarget({ provider: meta.id, environment: r.environment }); }}
                              >
                                <Trash2 className="mr-1 h-3.5 w-3.5" aria-hidden /> Remove
                              </Button>
                            </>
                          ) : null}
                        </div>
                      </div>
                      <ul className="mt-2 space-y-1">
                        {r.fieldKeys.map((k) => (
                          <li key={k} className="flex items-center justify-between gap-3 rounded-lg bg-[#F7FAFD] px-2.5 py-1.5">
                            <span className="min-w-0 truncate font-mono text-[11px] text-[#5A6B84]">{k}</span>
                            <span className="shrink-0 font-mono text-[11px] font-semibold text-[#10234F]">{r.masks[k] ?? "••••"}</span>
                          </li>
                        ))}
                      </ul>
                      <p className="mt-2 text-[10.5px] text-[#8A94A6]">
                        Updated {fmtDT(r.updatedAt)} · by {r.updatedByEmail ?? "unknown"}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="mt-3 rounded-xl border border-dashed border-[#C9D8E6] bg-[#F7FAFD] px-3.5 py-3 text-[12px] text-[#5A6B84]">
                  Nothing staged for this provider yet. Fields you&apos;ll be asked for:{" "}
                  <span className="font-mono text-[11px] text-[#8A94A6]">{meta.fields.map((f) => f.key).join(", ")}</span>
                </div>
              )}

              {canEdit ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button size="sm" className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]" onClick={() => openStage(meta.id, "sandbox")}>
                    Stage sandbox keys
                  </Button>
                  <Button size="sm" variant="outline" className="rounded-full" onClick={() => openStage(meta.id, "live")}>
                    Stage live keys
                  </Button>
                </div>
              ) : null}
            </SectionCard>
          );
        })}

        {/* Vault posture card — full width under the provider cards */}
        <SectionCard icon={ShieldCheck} iconCls="text-[#10B981]" title="Vault posture — how secrets are protected" className="xl:col-span-2">
          <ul className="space-y-2.5 text-[12px] leading-relaxed text-[#5A6B84]">
            <li className="flex gap-2"><CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
              <span><span className="font-semibold text-[#10234F]">Encrypted at rest.</span> AES-256-GCM envelope per key set, versioned (<span className="font-mono text-[11px]">v1</span>) so keys can rotate.</span></li>
            <li className="flex gap-2"><CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
              <span><span className="font-semibold text-[#10234F]">Write-protected.</span> Superadmin + your password re-verified on every save or removal; failed attempts are audited with a delay.</span></li>
            <li className="flex gap-2"><CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
              <span><span className="font-semibold text-[#10234F]">Never displayed again.</span> The API returns masks only (<span className="font-mono text-[11px]">sk_l••••1234</span>); even the audit trail stores keys + masks, not values.</span></li>
            <li className="flex gap-2"><CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
              <span><span className="font-semibold text-[#10234F]">Registry-validated.</span> Only known field keys for the chosen provider are stored — no free-form secret blobs.</span></li>
            <li className="flex gap-2"><CircleCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
              <span><span className="font-semibold text-[#10234F]">Single read point.</span> Future adapters fetch secrets via <span className="font-mono text-[11px]">readStagedPspCredentials()</span> — nothing else touches the vault.</span></li>
          </ul>
          <p className="mt-3 rounded-xl bg-[#F7FAFD] px-3 py-2 text-[11px] leading-relaxed text-[#8A94A6]">
            Production posture: if <span className="font-mono">PSP_VAULT_KEY</span> is missing on a deployment, staging is refused
            outright (503) rather than degrading to plaintext.
          </p>
        </SectionCard>
      </div>

      {/* ---------------- PSP availability (runtime checkout routing) ---------------- */}
      <SectionCard
        icon={Zap}
        iconCls="text-[#0D9488]"
        title="PSP Availability"
        actions={
          <StatusPill tone={data.buyerVisibleMethods.length === 0 ? "red" : "green"}>
            {data.buyerVisibleMethods.length} of {data.checkoutMethods.length} methods live
          </StatusPill>
        }
      >
        <p className="text-[12.5px] leading-relaxed text-[#41556F]">
          Control which payment methods are available at checkout. Switching a PSP off hides its checkout methods from buyers instantly — the buyer method list and the server gate read the same setting.
        </p>
        <div className="my-4 h-px bg-[#E6EDF4]" />
        {data.buyerVisibleMethods.length === 0 ? (
          <div className="mb-4">
            <SoftBanner tone="red" icon={ShieldAlert} title="Checkout is effectively closed">
              Every PSP is switched off — buyers currently have no selectable payment method. Turn a PSP back on to reopen checkout.
            </SoftBanner>
          </div>
        ) : null}
        <div className="space-y-4">
          {data.providers.map((p) => {
            const tile = PSP_AVAILABILITY_ICONS[p.id] ?? PSP_AVAILABILITY_ICON_FALLBACK;
            return (
              <div key={p.id} className="flex items-center gap-3.5 rounded-2xl border border-[#E6EDF4] bg-white p-3.5 sm:px-4">
                {/* brand icon tile */}
                <div className={cn("flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-2xl", tile.tileCls)}>
                  {tile.kind === "img" ? (
                    <img src={tile.src} alt="" aria-hidden="true" className={tile.imgCls} />
                  ) : (
                    <tile.Component className="size-5" />
                  )}
                </div>
                {/* text block */}
                <div className="min-w-0 flex-1">
                  <p className="text-[13.5px] font-bold text-[#10234F]">{p.label}</p>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span className="font-mono text-[11px] text-[#8A94A6]">{p.id}</span>
                    {p.awaitingAdapter ? (
                      <span className="rounded-full bg-[#FEF3C7] px-2.5 py-0.5 text-[11px] font-semibold text-[#D97706]">Awaiting Adapter</span>
                    ) : (
                      <span className="rounded-full bg-[#DBEAFE] px-2.5 py-0.5 text-[11px] font-semibold text-[#2563EB]">Sandbox</span>
                    )}
                  </div>
                </div>
                {/* toggle */}
                <button
                  type="button"
                  role="switch"
                  aria-checked={p.enabled}
                  aria-label={`Availability switch for ${p.label}`}
                  disabled={!canEdit || busyPsp === p.id}
                  onClick={() => onSwitch(p.id, !p.enabled)}
                  title={!canEdit ? "Superadmin only" : undefined}
                  className={cn(
                    "relative h-8 w-[68px] shrink-0 rounded-full transition-colors duration-200",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#0D9488] focus-visible:ring-offset-2",
                    "disabled:cursor-not-allowed disabled:opacity-50",
                    p.enabled ? "bg-[#14B8A6]" : "bg-[#EF5350]",
                    busyPsp === p.id && "animate-pulse"
                  )}
                >
                  <span className={cn("absolute top-1 size-6 rounded-full bg-white shadow-sm transition-all duration-200", p.enabled ? "left-[40px]" : "left-1")} />
                  <span className={cn("absolute inset-y-0 flex items-center text-[10px] font-extrabold uppercase tracking-widest text-white", p.enabled ? "left-3.5" : "right-3.5")}>
                    {p.enabled ? "On" : "Off"}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
        {!canEdit ? (
          <p className="mt-3 text-[11px] text-[#8A94A6]">Switching availability requires a superadmin (settings.manage).</p>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-[#DDF1EF] px-4 py-3">
          <Info className="size-4 shrink-0 text-[#0D9488]" />
          <p className="text-[12.5px] font-medium text-[#10234F]">Changes take effect immediately.</p>
          <span className="hidden h-4 w-px bg-[#0D9488]/30 sm:block" />
          <span className="font-mono text-[11px] text-[#0F766E]">payments.providers.availability</span>
        </div>
      </SectionCard>

      <StageCredentialDialog
        target={stageTarget}
        providerMeta={stageMeta}
        existing={stageTarget ? rowFor(stageTarget.provider, stageTarget.environment) : null}
        onOpenChange={(o) => { if (!o) setStageTarget(null); }}
        onChanged={onChanged}
      />

      <ConfirmDialog
        open={!!removeTarget}
        onOpenChange={(o) => { if (!o) setRemoveTarget(null); }}
        title={`Remove ${removeTarget?.provider ?? ""} ${removeTarget?.environment ?? ""} credentials?`}
        description="The encrypted row is deleted for good. You can re-stage the set any time."
        confirmLabel={removing ? "Removing…" : "Delete key set"}
        destructive
        loading={removing}
        onConfirm={() => void submitRemove()}
      >
        <div className="space-y-1.5">
          <Label htmlFor="psp-cred-del-password" className="text-[12.5px] font-semibold text-[#3A4A6B]">Confirm with your admin password</Label>
          <Input
            id="psp-cred-del-password"
            type="password"
            value={removePassword}
            onChange={(e) => setRemovePassword(e.target.value)}
            placeholder="Your superadmin password"
            autoComplete="current-password"
            className="min-h-[44px] rounded-xl"
          />
          {removeErr ? <p className="text-xs font-medium text-red-600" role="alert">{removeErr}</p> : null}
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={pendingOff != null}
        onOpenChange={(open) => {
          if (!open) setPendingOff(null);
        }}
        title={`Switch ${pendingOff?.label ?? ""} off?`}
        description={
          pendingOff
            ? `This hides ${pendingOff.methodLabels.join(", ")} from buyer checkout immediately. Buyers will no longer be able to select ${
                pendingOff.methodLabels.length === 1 ? "it" : "them"
              }, and the create route rejects them (400 PROVIDER_DISABLED). In-flight payment groups and webhooks are unaffected.`
            : ""
        }
        confirmLabel="Switch off"
        destructive
        loading={busyPsp != null}
        onConfirm={() => {
          if (pendingOff) void applySwitch(pendingOff.pspId, false).finally(() => setPendingOff(null));
        }}
      />
    </div>
  );
}

/* =================================================================== */
/* TAB 3 — SPLIT SETTLEMENT                                             */
/* =================================================================== */

function SplitSettlementTab({ data, canManage, onChanged }: { data: PaymentGatewayData; canManage: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);

  // Scaffold guard: enabling auto-settle is rejected server-side (409
  // PSP_ADAPTER_REQUIRED) until a production PSP adapter exists — the toast
  // surfaces that honest message.
  const tryEnableAutoSettle = async () => {
    setBusy(true);
    try {
      await apiSend<PspSettingsPutData>("/api/admin/commission/psp-settings", "PUT", { autoSettle: true });
      toast.success("Auto-settle enabled");
      onChanged();
    } catch (e) {
      toast.info("Auto-settle stays off", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const recordMockProvider = async () => {
    setBusy(true);
    try {
      await apiSend<PspSettingsPutData>("/api/admin/commission/psp-settings", "PUT", { provider: "mock" });
      toast.success("Sandbox mock recorded as the split provider");
      onChanged();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  const split = data.split;

  return (
    <div className="space-y-5">
      <SoftBanner tone="amber" icon={Webhook} title="Dormant scaffold — honest by design">
        With a licensed PSP (Option B), the gateway webhook mirrors each split settlement into the ledger and wallet caches refresh
        automatically on release. Until a production adapter exists, auto-settle stays <span className="font-semibold">OFF</span> —
        enabling it is blocked server-side (409 <span className="font-mono">PSP_ADAPTER_REQUIRED</span>), so the toggle can never fake
        a settlement.
      </SoftBanner>

      <SectionCard icon={Zap} iconCls="text-[#F59E0B]" title="Auto-update on payment release"
        actions={<StatusPill tone={split.autoSettle ? "green" : "amber"}>{split.autoSettle ? "on" : "off"}</StatusPill>}>
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#E6EDF4] bg-[#F7FAFD] p-3.5">
          <div className="min-w-0">
            <p className="text-[14px] font-bold text-[#10234F]">Mirror gateway settlements into the ledger automatically</p>
            <p className="mt-0.5 text-[11.5px] text-[#8A94A6]">
              When enabled (adapter required), each confirmed split posts to the ledger and seller wallets self-update on release.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Switch
              checked={split.autoSettle}
              disabled={busy || !canManage}
              onCheckedChange={() => void tryEnableAutoSettle()}
              aria-label="Toggle PSP split auto-settle"
            />
            {!canManage ? <span className="text-[10.5px] text-[#8A94A6]">requires commission.manage</span> : null}
          </div>
        </div>
      </SectionCard>

      <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
        <SectionCard icon={Webhook} iconCls="text-[#2388D8]" title="Webhook endpoint (per provider)">
          <p className="break-all font-mono text-[12.5px] text-[#0D9488]">{split.webhookPath}</p>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#8A94A6]">
            Signature-verified in <span className="font-mono">webhooks/payments/process.ts</span> — constant-time compare with a replay
            window. The sandbox mock conforms today; a production adapter registers its own verifier.
          </p>
        </SectionCard>
        <SectionCard icon={Landmark} iconCls="text-[#10B981]" title="Last gateway settlement">
          {split.lastSettlement ? (
            <>
              <p className="truncate text-[13px] font-semibold text-[#10234F]">{split.lastSettlement.description}</p>
              <p className="text-[11.5px] text-[#8A94A6]">{fmtDT(split.lastSettlement.occurredAt)} · {rm2(split.lastSettlement.amountMinor)}</p>
            </>
          ) : (
            <p className="text-[11.5px] text-[#8A94A6]">No gateway settlement posted yet.</p>
          )}
        </SectionCard>
      </div>

      <SectionCard icon={KeyRound} iconCls="text-[#B45309]" title="Split provider candidates">
        <div className={cn("overflow-x-auto", SCROLL)}>
          <table className="w-full min-w-[560px] text-left text-[13px]">
            <thead>
              <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                <th className="rounded-l-lg px-3 py-2.5">Provider</th>
                <th className="px-3 py-2.5">Split capability</th>
                <th className="px-3 py-2.5 text-center">Status</th>
                <th className="rounded-r-lg px-3 py-2.5 text-right">Active provider</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EDF2F7]">
              {data.providers.map((c) => {
                const isActive = split.provider === c.id;
                return (
                  <tr key={c.id} className={cn("bg-white transition-colors hover:bg-[#F7FAFD]", isActive && "bg-[#F0FBF8]")}>
                    <td className="px-3 py-2.5 text-[#3A4A6B]">
                      <p className="font-semibold">{c.label}</p>
                      <p className="font-mono text-[11px] text-[#8A94A6]">{c.id}</p>
                    </td>
                    <td className="px-3 py-2.5 text-[11.5px] text-[#5A6B84]">{c.note}</td>
                    <td className="px-3 py-2.5 text-center">
                      {c.awaitingAdapter ? <StatusPill tone="amber">awaiting adapter</StatusPill> : <StatusPill tone="green">sandbox active</StatusPill>}
                    </td>
                    <td className="px-3 py-2.5 text-right">
                      {isActive ? (
                        <span className="inline-flex items-center gap-1 text-[12px] font-bold text-[#0D9488]"><CircleCheck className="h-4 w-4" aria-hidden /> active</span>
                      ) : !c.awaitingAdapter && canManage ? (
                        <Button size="sm" variant="outline" className="rounded-full" disabled={busy} onClick={() => void recordMockProvider()}>
                          Record as active
                        </Button>
                      ) : (
                        <span className="text-[11px] text-[#8A94A6]">—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <p className="mt-3 flex items-start gap-1.5 text-[11px] text-[#8A94A6]">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#10B981]" aria-hidden />
          Recording a provider without an adapter is rejected server-side (409 <span className="font-mono">PSP_ADAPTER_REQUIRED</span>) —
          only the sandbox mock can be recorded today.
        </p>
      </SectionCard>
    </div>
  );
}

/* =================================================================== */
/* TAB 4 — PAYOUT RAILS                                                 */
/* =================================================================== */

function PayoutRailsTab({ data, navigate }: { data: PaymentGatewayData; navigate: AdminNav["navigate"] }) {
  const mode = data.payoutRails.mode;
  const payoutTotal = data.payoutRails.payoutCounts.reduce((s, p) => s + p.count, 0);
  const countFor = (status: string) => data.payoutRails.payoutCounts.find((p) => p.status === status)?.count ?? 0;

  const modes: { id: "manual" | "transfer" | "bank_payout"; title: string; desc: string }[] = [
    {
      id: "manual",
      title: "Manual — the PSP is a human",
      desc: "Admin approves, finance marks paid/failed from bank evidence (the pre-scaffold flow). Safe default — no adapter involved.",
    },
    {
      id: "transfer",
      title: "Transfer — internal split settlement",
      desc: "A licensed PSP splits funds platform-internally (sub-account → platform ledger mirror; the GATEWAY → BANK_MAIN clearing model).",
    },
    {
      id: "bank_payout",
      title: "Bank payout — external transfer out",
      desc: "The PSP executes the bank transfer to the seller's account — the step finance ops performs manually today.",
    },
  ];

  return (
    <div className="space-y-5">
      <SoftBanner tone="blue" icon={Banknote} title="The PSP is a human today">
        Payout mode <span className="font-mono">manual</span> is the safe default: admin approve + finance mark-paid from bank evidence.
        Unknown, missing or malformed values for <span className="font-mono">psp.payouts.mode</span> always fall back to manual — money
        can never move on a bad setting. The adapter phases engage only when a real provider payout adapter ships
        (<span className="font-mono">lib/psp-adapter.ts</span>).
      </SoftBanner>

      <SectionCard icon={Sliders} iconCls="text-[#2388D8]" title="Payout execution mode"
        actions={<StatusPill tone={mode === "manual" ? "green" : "amber"}>{mode}</StatusPill>}>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          {modes.map((m) => (
            <div key={m.id} className={cn(
              "rounded-2xl border p-3.5",
              mode === m.id ? "border-[#5EEAD4] bg-[#F0FBF8] shadow-[0_0_0_1px_#5EEAD4]" : "border-[#E6EDF4] bg-white"
            )}>
              <div className="flex items-center justify-between gap-2">
                <p className="text-[13px] font-bold text-[#10234F]">{m.title}</p>
                {mode === m.id ? <StatusPill tone="green">active</StatusPill> : <StatusPill tone="slate">adapter phase</StatusPill>}
              </div>
              <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#5A6B84]">{m.desc}</p>
            </div>
          ))}
        </div>
        <p className="mt-3 text-[11px] text-[#8A94A6]">
          The mode is recorded in the Rails &amp; Settings tab (superadmin). Switching to an adapter phase today changes intent only — no
          payout flow invokes the adapter until the provider wiring ships.
        </p>
      </SectionCard>

      <div className="grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.18fr)]">
        <SectionCard icon={Banknote} iconCls="text-[#10B981]" title="Payout batches in flight"
          actions={<span className="text-[11px] text-[#8A94A6]">{payoutTotal} total</span>}>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <MiniStat label="Requested" value={String(countFor("requested"))} tone={countFor("requested") > 0 ? "amber" : "slate"} />
            <MiniStat label="Processing" value={String(countFor("processing"))} tone={countFor("processing") > 0 ? "amber" : "slate"} />
            <MiniStat label="Paid" value={String(countFor("paid"))} tone="teal" />
            <MiniStat label="Failed" value={String(countFor("failed"))} tone={countFor("failed") > 0 ? "red" : "slate"} />
            <MiniStat label="Rejected" value={String(countFor("rejected"))} tone="slate" />
            <MiniStat label="All time" value={String(payoutTotal)} tone="slate" />
          </div>
          <button
            type="button"
            onClick={() => navigate("payouts")}
            className="mt-4 flex h-10 w-full items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] text-[13px] font-bold text-white shadow-[0_4px_12px_rgba(0,196,180,0.3)] transition-transform hover:scale-[1.01]"
          >
            Open Payout Batches <ChevronRight className="h-4 w-4" aria-hidden />
          </button>
        </SectionCard>

        <SectionCard icon={ArrowRight} iconCls="text-[#2388D8]" title="How a payout moves">
          <div className="space-y-2.5 text-[12px] leading-relaxed text-[#41556F]">
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#E6EDF4] bg-[#F7FAFD] px-3 py-2.5">
              <StatusPill tone="amber">requested</StatusPill>
              <ArrowRight className="h-3.5 w-3.5 text-[#8A94A6]" aria-hidden />
              <span className="font-semibold">approve</span>
              <ArrowRight className="h-3.5 w-3.5 text-[#8A94A6]" aria-hidden />
              <StatusPill tone="blue">processing</StatusPill>
              <ArrowRight className="h-3.5 w-3.5 text-[#8A94A6]" aria-hidden />
              <span className="font-semibold">provider confirms</span>
              <ArrowRight className="h-3.5 w-3.5 text-[#8A94A6]" aria-hidden />
              <StatusPill tone="green">paid</StatusPill>
            </div>
            <ul className="space-y-1.5 pl-1">
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
                <span><span className="font-semibold">T3 at approve</span> — seller payable → payout clearing (the reservation).</span></li>
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
                <span><span className="font-semibold">T4 at paid</span> — clearing → bank; <span className="font-semibold">T4f at failed</span> — clearing → back to seller.</span></li>
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
                <span>Inbound PSP confirmation arrives as a <span className="font-semibold">signed webhook</span> (payout.succeeded / payout.failed).</span></li>
              <li className="flex gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#10B981]" aria-hidden />
                <span>The admin sync/sweep endpoints are the <span className="font-semibold">reconciliation surface</span> — read-only verification + stuck-payout alerting; they never flip status or move money.</span></li>
              <li className="flex gap-2"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#0D9488]" aria-hidden />
                <span>Guard rule: an <span className="font-semibold">unknown provider status never auto-succeeds</span> (nor auto-fails) a payout — unknowns go to human review.</span></li>
            </ul>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

/* =================================================================== */
/* TAB 5 — RAILS & SETTINGS                                             */
/* =================================================================== */

function RailsSettingsTab({ canEdit, onChanged }: { canEdit: boolean; onChanged: () => void }) {
  const settings = useApi<SettingRow[]>("/api/admin/settings");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  // Only the gateway rail group renders here; every other setting stays in
  // System → Settings.
  const rows = useMemo(
    () => (settings.data ?? []).filter((r) => r.meta?.group === "payments"),
    [settings.data]
  );

  useEffect(() => {
    // A refetch (after save) resets rows — drop any drafts for keys that no
    // longer match, keeping the dirty state honest.
    setDrafts((d) => {
      const next: Record<string, string> = {};
      for (const r of rows) if (d[r.key] !== undefined && d[r.key] !== r.valueJson) next[r.key] = d[r.key];
      return next;
    });
  }, [rows]);

  const current = (r: SettingRow) => drafts[r.key] ?? r.valueJson;
  const isDirty = (r: SettingRow) => drafts[r.key] !== undefined && drafts[r.key] !== r.valueJson;
  const dirtyRows = rows.filter(isDirty);

  const setValue = (r: SettingRow, valueJson: string) => setDrafts((d) => ({ ...d, [r.key]: valueJson }));

  const save = async () => {
    if (!canEdit || dirtyRows.length === 0) return;
    setSaving(true);
    try {
      await apiSend<AdminSettingsPutRow[]>("/api/admin/settings", "PUT", {
        settings: dirtyRows.map((r) => ({ key: r.key, valueJson: drafts[r.key] })),
      } satisfies SettingsPutBody);
      toast.success(dirtyRows.length === 1 ? "Rail setting saved" : `${dirtyRows.length} rail settings saved`, {
        description: dirtyRows.map((r) => r.key).join(", "),
      });
      setDrafts({});
      void settings.refetch();
      onChanged();
    } catch (e) {
      toast.error("Save failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const renderControl = (r: SettingRow) => {
    const field = r.meta.field;
    // `wired: false` keys stay viewable here but only ever record intent —
    // psp.payouts.mode is deliberately editable (it records the intended
    // phase) while payments.providers is display-only (a dead legacy list).
    const disabled = !canEdit || saving || r.key === "payments.providers";
    const valueJson = current(r);

    switch (field.kind) {
      case "boolean": {
        const on = parseVal<boolean>(valueJson, field.default);
        return <Switch checked={on} disabled={disabled} onCheckedChange={(v) => setValue(r, JSON.stringify(v))} aria-label={r.meta.label} />;
      }
      case "enum": {
        const v = parseVal<string>(valueJson, field.default);
        return (
          <Select value={v} disabled={disabled} onValueChange={(val) => setValue(r, JSON.stringify(val))}>
            <SelectTrigger className="min-h-[44px] w-full rounded-xl sm:w-64" aria-label={r.meta.label}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {field.options.map((o) => (
                <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        );
      }
      case "string_list": {
        const list = parseVal<string[]>(valueJson, field.default);
        return (
          <div className="flex w-full flex-wrap gap-2">
            {field.options.map((o) => {
              const active = list.includes(o.value);
              return (
                <span
                  key={o.value}
                  aria-label={`${o.label} — ${active ? "enabled (informational)" : "not listed"}`}
                  className={cn(
                    "inline-flex min-h-[36px] items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium",
                    active
                      ? "border-[#0D9488] bg-[#DDFBF4] text-[#0F766E]"
                      : "border-border bg-background text-muted-foreground"
                  )}
                >
                  {active ? <CheckCircle2 className="h-3 w-3" aria-hidden /> : null}
                  {o.label}
                </span>
              );
            })}
          </div>
        );
      }
      case "provider_map": {
        // payments.providers.availability — the raw per-PSP switches. The
        // guided surface (confirm dialog, effect preview) lives on the
        // Adapter Credentials tab; this is the direct settings view of the
        // same key, writing through the same audited PUT.
        const map = parseVal<Record<string, boolean>>(valueJson, field.default);
        return (
          <div className="flex w-full flex-wrap gap-2">
            {Object.keys(field.default).map((id) => (
              <span
                key={id}
                className={cn(
                  "inline-flex min-h-[36px] items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-bold",
                  map[id] === true
                    ? "border-[#0D9488] bg-[#DDFBF4] text-[#0F766E]"
                    : "border-border bg-background text-muted-foreground"
                )}
              >
                <Switch
                  checked={map[id] === true}
                  disabled={disabled}
                  onCheckedChange={(v) => setValue(r, JSON.stringify({ ...map, [id]: v }))}
                  className="scale-90"
                  aria-label={`${id} availability switch`}
                />
                {id}
              </span>
            ))}
          </div>
        );
      }
      default:
        return <span className="font-mono text-[11.5px] text-[#8A94A6]">{valueJson}</span>;
    }
  };

  return (
    <div className="space-y-5">
      <SoftBanner tone="blue" icon={Settings2} title="Gateway rail settings live here now">
        These keys moved from Settings → Payments &amp; PSP into the Payment Gateway console so every gateway control sits on one page.
        Editing requires the <span className="font-semibold">superadmin</span> role (<span className="font-mono">settings.manage</span>);
        every change is audited. All other platform settings remain in System → Settings.
      </SoftBanner>

      {!canEdit ? (
        <div className="flex items-center gap-2.5 rounded-2xl border border-[#F3D9A4] bg-gradient-to-r from-[#FDF4E3] to-[#FEF9F0] px-4 py-3">
          <LockKeyhole className="h-4.5 w-4.5 shrink-0 text-[#B45309]" aria-hidden />
          <p className="text-[12.5px] font-semibold text-[#7A5A17]">
            Read-only for your role — switch edits need a superadmin session (settings.manage capability).
          </p>
        </div>
      ) : null}

      <SectionCard
        icon={Sliders}
        iconCls="text-[#2388D8]"
        title="Payments & PSP — rail keys"
        actions={
          <Button
            size="sm"
            className="rounded-full bg-[#00C4B4] font-bold text-white hover:bg-[#0D9488]"
            disabled={!canEdit || saving || dirtyRows.length === 0}
            onClick={() => void save()}
          >
            {saving ? "Saving…" : dirtyRows.length > 0 ? `Save ${dirtyRows.length} change${dirtyRows.length > 1 ? "s" : ""}` : "Save"}
          </Button>
        }
      >
        {settings.error ? (
          <ErrorBanner message={settings.error} onRetry={() => void settings.refetch()} />
        ) : !settings.data ? (
          <Skeleton className="h-64" />
        ) : rows.length === 0 ? (
          <EmptyState title="No rail settings found" hint="The payments settings group returned no rows." />
        ) : (
          <div className="divide-y divide-[#EDF2F7]">
            {rows.map((r) => {
              const err = (() => {
                if (!isDirty(r)) return null;
                const res = validateSettingValue(r.key, current(r));
                return res.ok ? null : res.error;
              })();
              return (
                <div key={r.key} className={cn("flex flex-col gap-3 px-1 py-4", ["string_list", "provider_map"].includes(r.meta.field.kind) ? "sm:flex-col" : "sm:flex-row sm:items-center")}>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-[13.5px] font-semibold text-[#10234F]">{r.meta.label}</p>
                      {r.meta.danger ? <StatusPill tone="amber">danger</StatusPill> : null}
                      {isDirty(r) ? <StatusPill tone="blue">unsaved</StatusPill> : null}
                    </div>
                    <p className="mt-0.5 text-[11.5px] leading-relaxed text-[#5A6B84]">{r.meta.description}</p>
                    {r.meta.wiredNote ? <p className="mt-1 text-[11px] italic text-[#8A94A6]">{r.meta.wiredNote}</p> : null}
                    <p className="mt-1 font-mono text-[10px] text-[#8A94A6]/70">{r.meta.key}</p>
                  </div>
                  <div className={cn("flex items-center gap-2", ["string_list", "provider_map"].includes(r.meta.field.kind) ? "w-full" : "shrink-0")}>
                    {renderControl(r)}
                    {isDirty(r) ? (
                      <Button variant="ghost" size="sm" className="rounded-full text-[#5A6B84]" disabled={saving} onClick={() => setDrafts((d) => { const n = { ...d }; delete n[r.key]; return n; })}>
                        Undo
                      </Button>
                    ) : null}
                  </div>
                  {err ? <p className="text-xs font-medium text-red-600" role="alert">{err}</p> : null}
                </div>
              );
            })}
          </div>
        )}
        <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-[#8A94A6]">
          <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#10B981]" aria-hidden />
          F-27: the payment-simulate rail (<span className="font-mono">psp.mock.enabled</span>) can be switched OFF at runtime in
          production, but re-enabling it is a deploy-time action — the API refuses a runtime re-enable so a single compromised admin PUT
          can never reopen the mock money rails.
        </p>
      </SectionCard>
    </div>
  );
}

/* =================================================================== */
/* VIEW                                                                 */
/* =================================================================== */

export function PaymentGatewayView({ nav }: { nav: AdminNav }) {
  const [tab, setTab] = useState("status");
  const gateway = useApi<PaymentGatewayData>("/api/admin/payment-gateway");
  const me = useApp((s) => s.me);
  const role = me.loaded && me.admin ? me.admin.role : null;
  const canManageSplit = role != null && roleHasCap(role, "commission.manage");
  const canEditSettings = role === "superadmin";

  const data = gateway.data;
  const checkedAt = useMemo(() => new Date().toISOString(), [gateway.data]);
  const refreshAll = () => void gateway.refetch();

  const sandbox = data ? data.environment.nodeEnv !== "production" : true;

  const summaryItem = (icon: React.ReactNode, label: string, value: React.ReactNode, valueCls?: string) => (
    <div className="flex min-w-[150px] flex-auto items-center gap-3 px-4 py-1.5">
      {icon}
      <div className="min-w-0">
        <p className="text-[11.5px] text-[#8A94A6]">{label}</p>
        <p className={cn("whitespace-nowrap text-[15px] font-bold text-[#10234F] lg:text-[15.5px]", valueCls)}>{value}</p>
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
                <CreditCard className="h-7 w-7 text-[#14B8A6]" />
              </div>
              <div className="min-w-0">
                <h1 className="text-[20px] font-extrabold leading-tight tracking-tight text-[#10234F] sm:text-[27px]">
                  Payment Gateway
                </h1>
                <p className="mt-0.5 text-[12px] text-[#6B7A94] sm:text-[13px]">
                  PSP operations console — checkout rails, provider adapters, split settlement, payout execution and gateway settings.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              {data ? (
                data.environment.mockRailsAllowed ? (
                  <span className="flex h-9 items-center gap-2 rounded-full bg-[#DCF5E3] px-3.5" title={sandbox ? "Sandbox environment — mock rails always allowed" : "Mock rails explicitly enabled by operator setting"}>
                    <span className="relative flex h-2.5 w-2.5">
                      <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
                      <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-[#22C55E]" />
                    </span>
                    <span className="text-[13px] font-semibold text-[#1E9E50]">{sandbox ? "Sandbox rails live" : "Mock rails enabled"}</span>
                  </span>
                ) : (
                  <span className="flex h-9 items-center gap-2 rounded-full bg-[#FEF3C7] px-3.5">
                    <span className="h-2.5 w-2.5 rounded-full bg-[#F59E0B]" />
                    <span className="text-[13px] font-semibold text-[#B45309]">Mock rails denied</span>
                  </span>
                )
              ) : null}
              <div aria-hidden className="hidden h-8 w-px bg-[#D7E1EC] sm:block" />
              <div className="hidden text-right sm:block">
                <p className="text-[11px] text-[#8A94A6]">Last Updated</p>
                <p className="text-[13px] font-semibold text-[#2A3550]">{data ? fmtDT(checkedAt) : "—"}</p>
              </div>
              <button
                type="button"
                onClick={refreshAll}
                disabled={gateway.loading}
                className="flex h-11 items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-5 text-[13.5px] font-semibold text-[#10234F] shadow-[0_2px_8px_rgba(20,50,100,0.10)] transition-shadow hover:shadow-[0_4px_12px_rgba(20,50,100,0.16)] disabled:opacity-60"
              >
                <RefreshCw className={cn("h-4 w-4 text-[#2388D8]", gateway.loading && "animate-spin")} aria-hidden />
                Refresh
              </button>
            </div>
          </header>

          {/* -------------------------- SUMMARY BAR -------------------------- */}
          <div className={cn(CARD, "flex flex-wrap items-center gap-y-2 px-2 py-3 sm:px-3")}>
            {summaryItem(
              <CreditCard className="h-[22px] w-[22px] shrink-0 text-[#10B981]" aria-hidden />,
              "Checkout methods",
              data ? `${data.buyerVisibleMethods.length}/${data.checkoutMethods.length} live` : "…"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <KeyRound className="h-[22px] w-[22px] shrink-0 text-[#B45309]" aria-hidden />,
              "Provider adapters",
              data
                ? `${data.providers.filter((p) => !p.awaitingAdapter).length} active · ${data.providers.filter((p) => p.awaitingAdapter).length} awaiting${data.credentials.rows.filter((r) => r.status === "staged").length > 0 ? ` · ${data.credentials.rows.filter((r) => r.status === "staged").length} staged` : ""}`
                : "…"
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <Banknote className="h-[22px] w-[22px] shrink-0 text-[#2388D8]" aria-hidden />,
              "Payout mode",
              data ? data.payoutRails.mode : "…",
              data && data.payoutRails.mode !== "manual" ? "text-[#B45309]" : undefined
            )}
            <div aria-hidden className="hidden h-10 w-px bg-[#E8EEF5] lg:block" />
            {summaryItem(
              <Webhook className="h-[22px] w-[22px] shrink-0 text-[#0D9488]" aria-hidden />,
              "Gateway events",
              data ? data.webhooks.totalRejected > 0 ? `${data.webhooks.totalProcessed} ok · ${data.webhooks.totalRejected} rejected` : `${data.webhooks.totalProcessed} processed` : "…",
              data && data.webhooks.totalRejected > 0 ? "text-[#DC2626]" : undefined
            )}
            <div className="flex min-w-[210px] flex-1 justify-end px-2">
              <a
                href="#nmf-gateway-status"
                onClick={() => setTab("status")}
                className="flex h-12 items-center gap-2.5 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] pl-2.5 pr-4 text-white shadow-[0_6px_16px_rgba(0,196,180,0.35)] transition-transform hover:scale-[1.02]"
                aria-label="Inspect the gateway status"
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-white/25">
                  <Zap className="h-[18px] w-[18px]" aria-hidden />
                </span>
                <span className="text-[14.5px] font-bold">Inspect gateway</span>
                <ChevronRight className="h-4 w-4" aria-hidden />
              </a>
            </div>
          </div>
        </div>
      </div>

      {/* ============================ TABS ============================ */}
      <Tabs value={tab} onValueChange={setTab} className="space-y-5">
        <TabsList
          aria-label="Payment gateway sections"
          className="h-auto w-full justify-start gap-1 overflow-x-auto rounded-full border border-[#DCEAF3] bg-white p-1.5 sm:w-auto"
        >
          <TabsTrigger value="status" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Activity className="h-4 w-4" aria-hidden /> Gateway Status
          </TabsTrigger>
          <TabsTrigger value="credentials" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <LockKeyhole className="h-4 w-4" aria-hidden /> Adapter Credentials
          </TabsTrigger>
          <TabsTrigger value="split" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Webhook className="h-4 w-4" aria-hidden /> Split Settlement
          </TabsTrigger>
          <TabsTrigger value="payouts" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Banknote className="h-4 w-4" aria-hidden /> Payout Rails
          </TabsTrigger>
          <TabsTrigger value="settings" className="min-h-[44px] gap-1.5 rounded-full px-4 text-[12.5px] font-bold text-[#5A6B84] data-[state=active]:bg-gradient-to-r data-[state=active]:from-[#00C4B4] data-[state=active]:to-[#0891B2] data-[state=active]:text-white data-[state=active]:shadow-[0_4px_12px_rgba(0,196,180,0.3)]">
            <Sliders className="h-4 w-4" aria-hidden /> Rails &amp; Settings
          </TabsTrigger>
        </TabsList>

        <TabsContent value="status" className="mt-0" id="nmf-gateway-status">
          {gateway.error ? (
            <ErrorBanner message={gateway.error} onRetry={refreshAll} />
          ) : !data ? (
            <Skeleton className="h-96" />
          ) : (
            <GatewayStatusTab data={data} navigate={nav.navigate} />
          )}
        </TabsContent>
        <TabsContent value="credentials" className="mt-0">
          {gateway.error ? (
            <ErrorBanner message={gateway.error} onRetry={refreshAll} />
          ) : !data ? (
            <Skeleton className="h-96" />
          ) : (
            <AdapterCredentialsTab data={data} canEdit={canEditSettings} onChanged={refreshAll} />
          )}
        </TabsContent>
        <TabsContent value="split" className="mt-0">
          {gateway.error ? (
            <ErrorBanner message={gateway.error} onRetry={refreshAll} />
          ) : !data ? (
            <Skeleton className="h-96" />
          ) : (
            <SplitSettlementTab data={data} canManage={canManageSplit} onChanged={refreshAll} />
          )}
        </TabsContent>
        <TabsContent value="payouts" className="mt-0">
          {gateway.error ? (
            <ErrorBanner message={gateway.error} onRetry={refreshAll} />
          ) : !data ? (
            <Skeleton className="h-96" />
          ) : (
            <PayoutRailsTab data={data} navigate={nav.navigate} />
          )}
        </TabsContent>
        <TabsContent value="settings" className="mt-0">
          <RailsSettingsTab canEdit={canEditSettings} onChanged={refreshAll} />
        </TabsContent>
      </Tabs>
    </div>
  );
}
