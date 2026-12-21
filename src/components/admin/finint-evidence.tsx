"use client";
// ============================================================================
// FINANCIAL INTEGRITY — plain-language renderers for the incident detail sheet
// (finint spec §7.4). The system keeps storing and transporting JSON (the
// append-only evidence document, the timeline detail, the ledger slice); these
// components only TRANSLATE that JSON into a structure anyone can read:
//
//   EvidenceCard  — the {first, latest} evidence document as a drift card:
//                   money KPI strip + allocation bar, field-by-field
//                   first-vs-latest comparison table, raw JSON drawer for
//                   auditors.
//   TimelineList  — the financial timeline as a vertical stepper with
//                   plain-language sentences, never JSON.stringify(detail).
//   LedgerTxnList — the ledger transactions touching the subject as
//                   money-movement rows: what happened, how much moved, from
//                   which account to which account, hold availability dates.
//
// Design language: the shared admin primitives (ui-bits) — compact,
// operational, slate + emerald/rose/amber accents.
// ============================================================================
import { useState } from "react";
import {
  AlertTriangle,
  Banknote,
  CheckCircle2,
  CirclePlay,
  Clock,
  CreditCard,
  Landmark,
  PauseOctagon,
  Radar,
  RotateCcw,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShoppingBag,
  SlidersHorizontal,
  Truck,
  UserRound,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { formatMinor } from "@/lib/money";
import { CopyButton, fmtDate, fmtDT, Money } from "./ui-bits";
import type { FinintFindingDetailData } from "@/lib/types/api-contract";

/* ========================================================================== */
/* 1. EVIDENCE CARD — the append-only {first, latest} document               */
/* ========================================================================== */

type Snap = Record<string, unknown>;

const isSnap = (v: unknown): v is Snap => typeof v === "object" && v !== null && !Array.isArray(v);

/** Curated labels + tooltips for the fields the watchdog records. Anything
 *  unknown falls back to a humanized camelCase key, so ANY finding code's
 *  evidence renders readable — not just HOLD_RELEASE_UNJUSTIFIED. */
const FIELD_META: Record<string, { label: string; hint?: string }> = {
  orderNumber: { label: "Order number" },
  orderStatus: { label: "Order status" },
  lineAvailableAt: {
    label: "Seller money becomes available",
    hint: "The payout-hold maturity stamped on the seller credit line when the order was paid. When this date arrives, the held money is released to the seller — the watchdog checks that a real event (collection, delivery, receipt or full refund) justifies it.",
  },
  creditMinor: { label: "Seller credit", hint: "What the seller earns from this order, before payout." },
  committedRefundMinor: { label: "Refunded so far", hint: "Refunds already committed against this order." },
  totalMinor: { label: "Order total", hint: "What the buyer paid (products + shipping)." },
  anchorsFound: {
    label: "Release anchors found",
    hint: "The events that justify releasing a seller payout hold: order collected / delivered / receipt confirmed, or a full refund. Empty means the hold lifted on date alone.",
  },
  amountMinor: { label: "Amount" },
  refundId: { label: "Refund ID" },
  returnType: { label: "Return type" },
  returnStatus: { label: "Return status" },
  walletId: { label: "Wallet ID" },
  txnId: { label: "Ledger transaction ID" },
};

function humanLabel(key: string): string {
  const meta = FIELD_META[key];
  if (meta) return meta.label;
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/Minor$/, "amount")
    .replace(/_At$/, "")
    .replace(/^./, (c) => c.toUpperCase());
}

function humanStatus(value: string): string {
  return value.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Render one evidence value in plain form: money as RM, ISO dates as
 *  date-times, arrays as chips, booleans as Yes/No, ids as mono. */
function EvidenceValue({ value }: { value: unknown }) {
  if (value === null || value === undefined || value === "") {
    return <span className="text-muted-foreground">—</span>;
  }
  if (typeof value === "number") return <span className="tabular-nums font-mono">{value.toLocaleString("en-MY")}</span>;
  if (typeof value === "boolean") return <span>{value ? "Yes" : "No"}</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="text-muted-foreground">None</span>;
    return (
      <span className="flex flex-wrap gap-1">
        {value.map((item, i) => (
          <span key={i} className="rounded border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px]">
            {String(item)}
          </span>
        ))}
      </span>
    );
  }
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/.test(s)) return <span className="tabular-nums">{fmtDT(s)}</span>;
  return <span className="font-mono text-[11px]">{s}</span>;
}

type EvidenceRow = {
  key: string;
  label: string;
  hint?: string;
  money: boolean;
  date: boolean;
  first: unknown;
  latest: unknown;
  changed: boolean;
};

function evidenceRows(first: Snap, latest: Snap | null): EvidenceRow[] {
  const keys = Array.from(new Set([...Object.keys(first), ...(latest ? Object.keys(latest) : [])]));
  return keys.map((key) => {
    const a = first[key];
    const b = latest ? latest[key] : undefined;
    // A field counts as changed when the latest re-scan holds a different
    // value — including when it disappeared (JSON.stringify(undefined) is
    // undefined, so it never string-collides with a real value).
    const changed = latest !== null && JSON.stringify(a) !== JSON.stringify(b);
    return {
      key,
      label: humanLabel(key),
      hint: FIELD_META[key]?.hint,
      money: /Minor$/.test(key) && typeof a === "number",
      date: /At$/.test(key) && typeof a === "string",
      first: a,
      latest: latest ? (key in latest ? b : null) : undefined,
      changed,
    };
  });
}

/**
 * The evidence card. Follows the approved sample UI: a compact header with a
 * drift verdict, a money KPI strip + allocation bar (when the evidence
 * carries money fields), a dense first-vs-latest comparison table, and a
 * collapsible raw-JSON drawer for auditors (the system data stays JSON).
 */
export function EvidenceCard({ evidence, findingCode }: { evidence: unknown; findingCode?: string }) {
  const [showRaw, setShowRaw] = useState(false);

  const doc = isSnap(evidence) ? evidence : null;
  const first = doc && isSnap(doc.first) ? doc.first : null;
  const latest = doc && isSnap(doc.latest) ? doc.latest : null;

  // Unrecognized / legacy evidence shape — still fully auditable via the
  // raw drawer, opened by default, plus an honest note.
  if (!first) {
    return (
      <div className="space-y-2">
        <p className="text-xs text-muted-foreground">
          This evidence document has an unrecognized shape — showing the raw system record.
        </p>
        <RawJson data={evidence} defaultOpen />
      </div>
    );
  }

  const rows = evidenceRows(first, latest);
  const changedCount = rows.filter((r) => r.changed).length;
  const hasLatest = latest !== null;
  const money = (k: string): number | null =>
    typeof (latest ?? first)[k] === "number" ? ((latest ?? first)[k] as number) : null;
  const total = money("totalMinor");
  const credit = money("creditMinor");
  const refund = money("committedRefundMinor");
  const showKpi = total !== null && credit !== null;
  const gap = showKpi ? Math.max(0, total - credit - (refund ?? 0)) : 0;
  const pct = (v: number) => (total && total > 0 ? Math.min(100, (v / total) * 100) : 0);

  return (
    <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
      {/* ---- compact top bar: verdict + raw JSON toggle */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2">
        <div className="flex items-center gap-2">
          {hasLatest && changedCount > 0 ? (
            <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600" />
          ) : (
            <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600" />
          )}
          <span className="text-xs font-semibold text-slate-900">Evidence (append-only)</span>
          <Badge
            variant="outline"
            className={cn(
              "text-[10px] font-medium",
              hasLatest && changedCount > 0
                ? "border-amber-200 bg-amber-50 text-amber-800"
                : "border-emerald-200 bg-emerald-50 text-emerald-700"
            )}
          >
            {!hasLatest ? "First sighting — not re-scanned yet" : changedCount > 0 ? `${changedCount} field${changedCount > 1 ? "s" : ""} changed` : "No drift since detection"}
          </Badge>
        </div>
        <Button variant="outline" size="sm" className="h-7 px-2 text-[11px]" onClick={() => setShowRaw((v) => !v)}>
          {showRaw ? "Hide raw JSON" : "View raw JSON"}
        </Button>
      </div>

      {/* ---- money KPI strip + allocation bar */}
      {showKpi ? (
        <div className="space-y-1.5 border-b border-slate-100 px-3 py-2">
          <div className="grid grid-cols-2 divide-x divide-slate-100 text-center sm:grid-cols-4">
            <div className="px-1">
              <p className="text-[10px] uppercase tracking-wide text-slate-400">Order total</p>
              <p className="text-xs font-semibold font-mono tabular-nums text-slate-900">{formatMinor(total)}</p>
            </div>
            <div className="px-1">
              <p className="text-[10px] uppercase tracking-wide text-slate-400">Seller credit</p>
              <p className="text-xs font-semibold font-mono tabular-nums text-emerald-700">{formatMinor(credit)}</p>
            </div>
            <div className="px-1">
              <p className="text-[10px] uppercase tracking-wide text-slate-400">Refunded</p>
              <p className="text-xs font-semibold font-mono tabular-nums text-rose-700">{formatMinor(refund ?? 0)}</p>
            </div>
            <div className="px-1">
              <p className="text-[10px] uppercase tracking-wide text-slate-400">Fees / remainder</p>
              <p className="text-xs font-semibold font-mono tabular-nums text-slate-600">{formatMinor(gap)}</p>
            </div>
          </div>
          <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
            <div style={{ width: `${pct(credit ?? 0)}%` }} className="bg-emerald-500" />
            <div style={{ width: `${pct(refund ?? 0)}%` }} className="bg-rose-500" />
            <div style={{ width: `${pct(gap)}%` }} className="bg-slate-300" />
          </div>
          <p className="text-[10px] text-muted-foreground">How the buyer&apos;s payment was split for this order.</p>
        </div>
      ) : null}

      {/* ---- first vs latest comparison table */}
      <div className="overflow-x-auto">
        <Table>
          <TableHeader>
            <TableRow className="bg-slate-50/70">
              <TableHead className="h-8 text-[10px] uppercase tracking-wider">Field</TableHead>
              <TableHead className="h-8 text-[10px] uppercase tracking-wider">When first detected</TableHead>
              <TableHead className="h-8 text-[10px] uppercase tracking-wider">At latest re-scan</TableHead>
              <TableHead className="h-8 text-right text-[10px] uppercase tracking-wider">State</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.key} className={r.changed ? "bg-amber-50/60" : undefined}>
                <TableCell className="py-1.5 whitespace-nowrap text-xs font-medium text-slate-700" title={r.hint}>
                  {r.label}
                </TableCell>
                <TableCell className={cn("py-1.5 text-xs", r.changed ? "text-slate-400 line-through" : "text-slate-700")}>
                  {r.money && typeof r.first === "number" ? <Money minor={r.first} /> : <EvidenceValue value={r.first} />}
                </TableCell>
                <TableCell className="py-1.5 text-xs text-slate-900">
                  {!hasLatest ? (
                    <span className="text-muted-foreground">not re-sighted yet</span>
                  ) : r.money && typeof r.latest === "number" ? (
                    <Money minor={r.latest} bold />
                  ) : (
                    <EvidenceValue value={r.latest} />
                  )}
                </TableCell>
                <TableCell className="py-1.5 text-right">
                  {!hasLatest ? (
                    <span className="text-[10px] text-muted-foreground">awaiting re-scan</span>
                  ) : r.changed ? (
                    <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-amber-700">changed</span>
                  ) : (
                    <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-emerald-600">
                      <CheckCircle2 className="h-3 w-3" /> same
                    </span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* ---- what this evidence means, in one plain sentence */}
      {findingCode === "HOLD_RELEASE_UNJUSTIFIED" ? (
        <p className="border-t border-slate-100 bg-slate-50/60 px-3 py-2 text-[11px] leading-relaxed text-muted-foreground">
          In plain words: the seller&apos;s payout-hold for this order matured on{" "}
          <span className="font-medium text-slate-700">{fmtDate(String(rows.find((r) => r.key === "lineAvailableAt")?.first ?? ""))}</span>{" "}
          and the money became withdrawable — but the watchdog found <span className="font-medium text-slate-700">no release anchor</span> (no
          collection, delivery, receipt confirmation or full refund) that justifies it.
        </p>
      ) : null}

      {/* ---- raw JSON drawer for auditors (system data stays JSON) */}
      {showRaw ? (
        <div className="border-t border-slate-200">
          <RawJson data={evidence} />
        </div>
      ) : null}
    </div>
  );
}

/** Collapsible raw JSON panel — the exact system record, copyable. */
function RawJson({ data, defaultOpen = false }: { data: unknown; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const json = safeJson(data);
  return (
    <div className="overflow-hidden">
      <div className="flex items-center justify-between bg-slate-100 px-3 py-1.5">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Raw JSON (system record)</span>
        <div className="flex items-center gap-1">
          <CopyButton text={json} label="Copy raw JSON" />
          <Button variant="ghost" size="sm" className="h-6 px-2 text-[10px]" onClick={() => setOpen((v) => !v)}>
            {open ? "Collapse" : "Expand"}
          </Button>
        </div>
      </div>
      {open ? (
        <pre className="max-h-56 overflow-auto bg-slate-50 p-3 text-[11px] leading-relaxed text-slate-700">{json}</pre>
      ) : null}
    </div>
  );
}

function safeJson(data: unknown): string {
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

/* ========================================================================== */
/* 2. TIMELINE LIST — the financial timeline as a plain-language stepper     */
/* ========================================================================== */

type TimelineEntry = FinintFindingDetailData["timeline"][number];

const KIND_ICON: Record<string, LucideIcon> = {
  detected: Radar,
  escalated: AlertTriangle,
  assigned: UserRound,
  containment_active: PauseOctagon,
  containment_released: CirclePlay,
  resolved: CheckCircle2,
};

const KIND_TONE: Record<string, string> = {
  detected: "border-teal-200 bg-teal-50 text-teal-700",
  escalated: "border-amber-200 bg-amber-50 text-amber-700",
  assigned: "border-violet-200 bg-violet-50 text-violet-700",
  containment_active: "border-red-200 bg-red-50 text-red-600",
  containment_released: "border-emerald-200 bg-emerald-50 text-emerald-700",
  resolved: "border-emerald-200 bg-emerald-50 text-emerald-700",
};

const KIND_TITLE: Record<string, string> = {
  detected: "Incident detected by the watchdog",
  escalated: "Escalated — review deadline passed",
  assigned: "Investigation assigned",
  containment_active: "Containment active — money flows on hold",
  containment_released: "Containment released — money flows resumed",
  resolved: "Resolved",
};

/** Render the timeline `detail` object as plain chips — never raw JSON. */
function DetailChips({ detail }: { detail: unknown }) {
  if (detail === null || detail === undefined) return null;
  if (typeof detail === "string") {
    return <p className="mt-1 text-[11px] italic leading-relaxed text-muted-foreground">“{detail}”</p>;
  }
  if (!isSnap(detail)) return null;
  const LABELS: Record<string, string> = {
    code: "code",
    severity: "severity",
    scanId: "scan",
    ruleCode: "rule",
    reason: "reason",
    reviewDueAt: "review due",
    scope: "scope",
  };
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {Object.entries(detail).map(([k, v]) => {
        if (v === null || v === undefined || v === "") return null;
        const label = LABELS[k] ?? k.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();
        const isDate = /At$/.test(k) && typeof v === "string";
        const display = isDate ? fmtDT(v) : String(v);
        return (
          <span key={k} className="inline-flex items-center gap-1 rounded-full border bg-muted/60 px-2 py-0.5 text-[10px]">
            <span className="text-muted-foreground">{label}</span>
            <span className="font-medium text-slate-700">{display.length > 24 ? `${display.slice(0, 24)}…` : display}</span>
          </span>
        );
      })}
    </div>
  );
}

/** The financial timeline — a vertical stepper where every entry reads as a
 *  sentence with structured chips, instead of `JSON.stringify(detail)`. */
export function TimelineList({ entries }: { entries: TimelineEntry[] }) {
  if (entries.length === 0) {
    return <p className="text-xs text-muted-foreground">No timeline events recorded yet.</p>;
  }
  return (
    <ol className="relative ml-1">
      {entries.map((e, i) => {
        const kind = e.kind ?? "other";
        const Icon = KIND_ICON[kind] ?? Clock;
        const tone = KIND_TONE[kind] ?? "border-slate-200 bg-slate-50 text-slate-500";
        const title = KIND_TITLE[kind] ?? humanStatus(e.action);
        const last = i === entries.length - 1;
        return (
          <li key={i} className="relative pb-4 pl-7 last:pb-0">
            {!last ? <span className="absolute bottom-0 left-[11px] top-6 w-px bg-slate-200" /> : null}
            <span className={cn("absolute left-0 top-0 flex h-6 w-6 items-center justify-center rounded-full border", tone)}>
              <Icon className="h-3 w-3" />
            </span>
            <div className="flex flex-wrap items-baseline justify-between gap-x-2">
              <p className="text-xs font-semibold text-slate-800">
                {kind === "containment_active" && e.scope ? `Containment active — ${humanStatus(e.scope)} money on hold` : kind === "resolved" && e.status === "false_positive" ? "Marked false positive" : title}
              </p>
              <span className="text-[11px] tabular-nums text-muted-foreground" title={fmtDT(e.at)}>
                {fmtDT(e.at)}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-muted-foreground">by {e.actor}</p>
            <DetailChips detail={e.detail} />
          </li>
        );
      })}
    </ol>
  );
}

/* ========================================================================== */
/* 3. LEDGER TXN LIST — money movements in plain language                    */
/* ========================================================================== */

type LedgerTxn = FinintFindingDetailData["ledgerTxns"][number];

const TXN_META: Record<string, { label: string; icon: LucideIcon; tone: string }> = {
  order_paid: { label: "Order paid — buyer payment captured", icon: ShoppingBag, tone: "border-emerald-200 bg-emerald-50 text-emerald-700" },
  refund: { label: "Refund — money returned to buyer", icon: RotateCcw, tone: "border-rose-200 bg-rose-50 text-rose-600" },
  gateway_settlement: { label: "PSP settled — gateway money moved to bank", icon: Landmark, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  payout_initiated: { label: "Seller payout started", icon: Send, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  payout_confirmed: { label: "Seller payout confirmed — bank transfer done", icon: Banknote, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  payout_failed: { label: "Seller payout failed — money returned to wallet", icon: XCircle, tone: "border-red-200 bg-red-50 text-red-600" },
  affiliate_payout_initiated: { label: "Affiliate payout approved", icon: Send, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  affiliate_payout_confirmed: { label: "Affiliate payout confirmed — paid", icon: Banknote, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  affiliate_payout_failed: { label: "Affiliate payout failed — reversed", icon: XCircle, tone: "border-red-200 bg-red-50 text-red-600" },
  admin_adjustment: { label: "Admin adjustment — manual wallet change", icon: SlidersHorizontal, tone: "border-slate-200 bg-slate-50 text-slate-600" },
  psp_charge: { label: "PSP processing fee charged to seller", icon: CreditCard, tone: "border-slate-200 bg-slate-50 text-slate-600" },
  provider_settlement: { label: "Provider settlement", icon: Landmark, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  shipping_charge: { label: "Shipping charged to seller", icon: Truck, tone: "border-slate-200 bg-slate-50 text-slate-600" },
  shipping_diff_return: { label: "Shipping difference returned to seller", icon: Truck, tone: "border-teal-200 bg-teal-50 text-teal-700" },
  shipping_retained: { label: "Shipping retained", icon: Truck, tone: "border-slate-200 bg-slate-50 text-slate-600" },
  shipping_shortfall: { label: "Courier shortfall collected", icon: Truck, tone: "border-red-200 bg-red-50 text-red-600" },
  shipping_settlement: { label: "Shipping settled", icon: Truck, tone: "border-teal-200 bg-teal-50 text-teal-700" },
};

/** Ledger account codes → plain names (the T-recipe vocabulary in lib/ledger.ts). */
function accountLabel(code: string): string {
  if (code.startsWith("GATEWAY:")) return `PSP gateway (${code.slice(8).replace(/_/g, " ").toLowerCase()})`;
  if (code.startsWith("SELLER:") && code.endsWith(":PAYABLE")) return "seller wallet";
  switch (code) {
    case "PLATFORM:BANK_MAIN": return "platform bank";
    case "PLATFORM:PAYOUT_CLEARING": return "payout clearing (in transit)";
    case "PLATFORM:REVENUE_COMMISSION": return "platform commission";
    case "PLATFORM:REVENUE_ADJUST": return "platform adjustment account";
    case "PLATFORM:AFFILIATE_LIABILITY": return "affiliate commission pool";
    case "PLATFORM:PSP_PASS_THROUGH": return "PSP fee (seller-borne)";
    case "PLATFORM:SHIPPING_CLEARING": return "shipping clearing";
    case "PLATFORM:EP_PREPAID": return "EasyParcel prepaid";
    case "PLATFORM:SHIPPING_RESERVE": return "shipping reserve (buyer-funded)";
    default: return code.replace(/[:_]/g, " ").toLowerCase();
  }
}

type LedgerLine = LedgerTxn["lines"][number];

function LineChip({ line }: { line: LedgerLine }) {
  const held = line.availableAt ? new Date(line.availableAt).getTime() > Date.now() : false;
  const matured = line.availableAt ? new Date(line.availableAt).getTime() <= Date.now() : false;
  return (
    <span className="inline-flex flex-wrap items-center gap-1 rounded-full border bg-muted/60 px-2 py-0.5 text-[10px]">
      <span className="text-slate-700">{accountLabel(line.accountCode)}</span>
      <Money minor={line.amountMinor} className="font-semibold text-slate-800" />
      {held ? <span className="font-medium text-amber-700">· hold lifts {fmtDate(line.availableAt)}</span> : null}
      {matured ? <span className="text-muted-foreground">· available since {fmtDate(line.availableAt)}</span> : null}
    </span>
  );
}

/** The ledger slice touching the incident subject — every money movement as
 *  "what happened · how much · from where → to where", with hold dates. */
export function LedgerTxnList({ txns }: { txns: LedgerTxn[] }) {
  if (txns.length === 0) {
    return <p className="text-xs text-muted-foreground">No money movements in the ledger touch this subject yet.</p>;
  }
  return (
    <div>
      <div className="divide-y divide-slate-100">
        {txns.map((t) => {
          const meta = TXN_META[t.txnType];
          const Icon = meta?.icon ?? Banknote;
          const tone = meta?.tone ?? "border-slate-200 bg-slate-50 text-slate-500";
          const debits = t.lines.filter((l) => l.direction === "debit");
          const credits = t.lines.filter((l) => l.direction === "credit");
          return (
            <div key={t.id} className="flex gap-3 py-2.5">
              <span className={cn("mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border", tone)}>
                <Icon className="h-3 w-3" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-2">
                  <p className="text-xs font-semibold text-slate-800">{meta?.label ?? humanStatus(t.txnType)}</p>
                  <Money minor={t.amountMinor} bold className="text-slate-900" />
                </div>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {fmtDT(t.occurredAt)}
                  {t.description ? ` — ${t.description}` : ""}
                </p>
                {t.reasonCode ? (
                  <p className="mt-0.5 text-[10px] text-muted-foreground">reason code: <span className="font-mono">{t.reasonCode}</span></p>
                ) : null}
                <div className="mt-1.5 space-y-1">
                  {debits.length > 0 ? (
                    <p className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                      <span className="font-medium uppercase tracking-wide">Money from</span>
                      {debits.map((l, i) => <LineChip key={i} line={l} />)}
                    </p>
                  ) : null}
                  {credits.length > 0 ? (
                    <p className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                      <span className="font-medium uppercase tracking-wide">Money to</span>
                      {credits.map((l, i) => <LineChip key={i} line={l} />)}
                    </p>
                  ) : null}
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <p className="mt-2 text-[10px] leading-relaxed text-muted-foreground">
        Every entry balances — money debited from one account is credited to another (double-entry). Amounts in RM. Most recent {txns.length} shown.
      </p>
    </div>
  );
}
