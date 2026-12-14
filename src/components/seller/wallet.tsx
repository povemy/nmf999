"use client";
// Task 2-d — SD-06/07 Wallet & Payouts: balance cards (ledger truth), recent
// ledger lines, payout history, bank accounts with add dialog.
// Every recent-activity row is clickable and opens the individual activity
// page (txn context + related order/payout) — same pattern as Orders detail.
// nav-reorg — the grace-period release schedule (R2-UI) lives here as the
// "Pending releases" tab, controlled through SellerNav.walletTab.
import { useState } from "react";
import {
  apiSend,
  EmptyState,
  MoneyInput,
  RowsSkeleton,
  StatCard,
  StatusChip,
  platformFeePhrase,
  fmtDate,
  fmtDateTime,
  formatMinor,
  holdAfterPayment,
  runMutation,
  useApi,
  useSellerTerms,
  type BankAccount,
  type SellerNav,
  type WalletTab,
} from "./ui-bits";
import type {
  BankAccountBody,
  BankAccountPublic,
  SellerPayoutRequestBody,
  SellerPayoutRequestData,
  SellerWalletActivityData,
  SellerWalletData,
  SellerSettlementSubmitBody,
  WalletSettlementRow,
} from "@/lib/types/api-contract";
import { HOLD_AWAITING_LABEL, isHoldSentinel } from "@/lib/hold-sentinel";
import SellerPendingReleases from "./pending-releases";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PlatformFeeStagesCard } from "./fee-stages";
import { ArrowLeft, ArrowRight, Banknote, Clock3, Coins, Hourglass, Landmark, PiggyBank, Plus, ReceiptText, ShieldCheck, Wallet2 } from "lucide-react";
import { cn } from "@/lib/utils";

const BANKS = ["Maybank", "CIMB", "Public Bank", "Bank Rakyat", "Hong Leong"];

// FIN-3b (3b.2) — seller-facing payout status labels. Display-only map: the
// API keeps returning the raw status strings (requested/processing/paid/…);
// every payout status on the wallet renders through PayoutStatusChip so the
// wording is consistent between the payout table, the open-request banner and
// the activity feed. "Paid" is only ever shown when the row's status is paid
// (paidAt set server-side by the mark-paid/PSP-confirmed transition).
const STATUS_LABELS: Record<string, string> = {
  requested: "Awaiting approval",
  processing: "Processing",
  paid: "Paid",
  failed: "Failed",
  rejected: "Rejected",
  returned: "Returned",
  reversed: "Reversed",
};

// Same tones the shared seller StatusChip assigns to these statuses (amber in
// progress, emerald paid, rose failed/rejected, muted for future/rare states).
const PAYOUT_CHIP_CLASS: Record<string, string> = {
  requested: "bg-amber-100 text-amber-800 border-amber-200",
  processing: "bg-amber-100 text-amber-800 border-amber-200",
  paid: "bg-emerald-100 text-emerald-800 border-emerald-200",
  failed: "bg-rose-100 text-rose-800 border-rose-200",
  rejected: "bg-rose-100 text-rose-800 border-rose-200",
};

function PayoutStatusChip({ status, className }: { status: string; className?: string }) {
  const s = (status ?? "").toLowerCase();
  return (
    <Badge
      variant="outline"
      className={cn("border font-medium", PAYOUT_CHIP_CLASS[s] ?? "bg-muted text-muted-foreground border-border", className)}
    >
      {STATUS_LABELS[s] ?? s.replace(/_/g, " ")}
    </Badge>
  );
}

export default function SellerWallet(
  { focusActivityId, walletTab, onNavigate }: { focusActivityId?: string; walletTab?: WalletTab; onNavigate?: (n: SellerNav) => void } = {},
) {
  // Individual activity page (deep-linkable, same pattern as Orders detail)
  if (focusActivityId && onNavigate) {
    return <LedgerActivityDetail activityId={focusActivityId} onBack={() => onNavigate({ view: "wallet" })} onNavigate={onNavigate} />;
  }

  // nav-reorg — Pending releases is a tab of Wallet & Payouts. The tab state
  // is controlled through SellerNav (never local) so every deep link keeps
  // working: "View release schedule", the Pending StatCard, and future
  // notifications can land directly on the schedule tab.
  const noop = () => undefined;
  return (
    <Tabs value={walletTab ?? "overview"} onValueChange={(v) => onNavigate?.({ view: "wallet", walletTab: v as WalletTab })}>
      <TabsList className="mb-4">
        <TabsTrigger value="overview" className="min-h-[44px]">
          Overview
        </TabsTrigger>
        <TabsTrigger value="pending" className="min-h-[44px] gap-1.5">
          <Hourglass className="h-3.5 w-3.5" aria-hidden /> Pending releases
        </TabsTrigger>
      </TabsList>
      <TabsContent value="overview" className="mt-0">
        <WalletOverview onNavigate={onNavigate} />
      </TabsContent>
      <TabsContent value="pending" className="mt-0">
        <SellerPendingReleases onNavigate={onNavigate ?? noop} />
      </TabsContent>
    </Tabs>
  );
}

function WalletOverview({ onNavigate }: { onNavigate?: (n: SellerNav) => void }) {
  const { data, loading, error, refetch } = useApi<SellerWalletData>("/api/store/wallet");
  const { data: bankAccounts, refetch: refetchBanks } = useApi<BankAccountPublic[]>("/api/store/bank-accounts");
  // ADDENDUM #8 — live platform terms (hold window + commission %) so admin
  // changes reflect here automatically (was hardcoded "7 days" / "8%").
  const { terms } = useSellerTerms();
  const [addOpen, setAddOpen] = useState(false);
  const [requestOpen, setRequestOpen] = useState(false);

  const openActivity = (id: string) => onNavigate?.({ view: "wallet", activityId: id });

  // SLOW-010 (browser-audit Task 2-c) — the payout-request CTA used to sit
  // behind the FULL wallet payload gate (the whole view collapsed into
  // skeletons on every load/refetch). The shell's storeMe wallet summary is
  // NOT passed into this view (shell wiring feeds SellerSettings only), so:
  //   • first load  → the CTA section renders IMMEDIATELY with skeleton
  //     placeholders (below) instead of hiding behind the loader;
  //   • any data    → the real CTA renders, and keeps rendering through
  //     background refetches (bank-account dialog / payout onDone → refetch).
  // The payout request flow itself is untouched — only its gating changed.
  if (loading && !data) {
    return (
      <div className="space-y-6">
        {/* payout request CTA — visible immediately, skeleton while loading */}
        <section aria-label="Payout request" className="rounded-xl border bg-card p-4">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
              <Banknote className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-3 w-64 max-w-full" />
            </div>
            <Skeleton className="h-10 w-36 rounded-md" />
          </div>
        </section>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <RowsSkeleton key={i} rows={1} />
          ))}
        </div>
        <RowsSkeleton rows={5} />
      </div>
    );
  }
  if (error || !data) {
    return <Card><CardContent className="p-6 text-sm text-rose-600">Could not load wallet{error ? `: ${error}` : ""}</CardContent></Card>;
  }

  const w = data.wallet;
  const minPayout = data.minPayoutMinor ?? 1000;
  const openRequest = data.openRequest ?? null;
  const settlement = data.settlement ?? null;

  return (
    <div className="space-y-6">
      {/* 2026-12-14 debt-settlement rail — negative-balance explanation +
          active case (submit transfer proof) — before the money CTAs. */}
      <DebtSettlementCard
        availableMinor={w.availableMinor}
        settlement={settlement}
        onSubmitted={() => void refetch()}
      />
      {/* payout request CTA + pending banner */}
      <section aria-label="Payout request" className="rounded-xl border bg-card p-4">
        {openRequest ? (
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-amber-100 text-amber-700">
              <Clock3 className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">
                Payout request {openRequest.referenceNo} · {formatMinor(openRequest.amountMinor)} — awaiting approval
              </p>
              <p className="text-xs text-muted-foreground">
                Requested {fmtDateTime(openRequest.createdAt)}. NOMOFEE finance reviews payout requests — the amount stays in your available balance until the transfer is initiated.
              </p>
            </div>
            <PayoutStatusChip status="requested" />
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 text-primary">
              <Banknote className="h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold">Ready to get paid?</p>
              <p className="text-xs text-muted-foreground">
                Request a payout of your available balance (min {formatMinor(minPayout)}). NOMOFEE reviews and transfers to your bank — usually within 1–3 working days.
              </p>
            </div>
            <Button
              className="min-h-[44px] gap-2"
              onClick={() => setRequestOpen(true)}
              disabled={w.availableMinor < minPayout || (bankAccounts ?? []).length === 0}
            >
              <Banknote className="h-4 w-4" />
              Request payout
            </Button>
          </div>
        )}
        {!openRequest && w.availableMinor < minPayout ? (
          <p className="mt-2 text-xs text-muted-foreground">
            Available balance is below the {formatMinor(minPayout)} minimum — keep selling and request once you clear it.
          </p>
        ) : null}
        {!openRequest && (bankAccounts ?? []).length === 0 ? (
          <p className="mt-2 text-xs text-muted-foreground">Add a bank account below to enable payout requests.</p>
        ) : null}
        {/* R2-UI — deep-link to the grace-period release schedule (pending tab). */}
        {onNavigate ? (
          <button
            type="button"
            onClick={() => onNavigate({ view: "wallet", walletTab: "pending" })}
            className="mt-2 inline-flex min-h-[44px] items-center gap-1 text-xs font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            View release schedule <ArrowRight className="h-3 w-3" />
          </button>
        ) : null}
      </section>

      {/* balance cards */}
      <section aria-label="Balances" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Pending"
          value={formatMinor(w.pendingMinor)}
          sub={terms ? `Available ${holdAfterPayment(terms)} (hold)` : "Available after the clearing hold"}
          icon={<Clock3 className="h-4 w-4" />}
          tone="warn"
          onClick={onNavigate ? () => onNavigate({ view: "wallet", walletTab: "pending" }) : undefined}
        />
        <StatCard
          label="Available"
          value={formatMinor(w.availableMinor)}
          sub={w.availableMinor < 0 ? "Negative — check for refunds/adjustments" : "Ready for the next payout batch"}
          icon={<Wallet2 className="h-4 w-4" />}
          tone={w.availableMinor < 0 ? "bad" : undefined}
        />
        <StatCard label="Lifetime earned" value={formatMinor(w.lifetimeEarnedMinor)} sub="Gross seller net, all time" icon={<PiggyBank className="h-4 w-4" />} />
        <StatCard
          label="Commission paid"
          value={formatMinor(w.lifetimeCommissionMinor)}
          sub={terms ? `${platformFeePhrase(terms)} platform fee, all time` : "Platform fee, all time"}
          icon={<Coins className="h-4 w-4" />}
        />
      </section>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* ledger */}
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-sm">
              <ReceiptText className="h-4 w-4 text-primary" /> Recent ledger activity
            </CardTitle>
          </CardHeader>
          <CardContent>
            {data.recentLines.length === 0 ? (
              <EmptyState title="No wallet activity yet" hint="When orders are paid you'll see credits here after the clearing hold." />
            ) : (
              <div className="max-h-96 overflow-y-auto overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>When</TableHead>
                      <TableHead>Memo</TableHead>
                      <TableHead>Direction</TableHead>
                      <TableHead className="text-right">Amount</TableHead>
                      <TableHead aria-label="Open activity" />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.recentLines.map((l) => (
                      <TableRow
                        key={l.id}
                        className="cursor-pointer transition-colors hover:bg-muted/50"
                        onClick={() => openActivity(l.id)}
                        aria-label={`View activity: ${l.memo ?? l.txn.description ?? l.txn.txnType}`}
                      >
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{fmtDateTime(l.createdAt)}</TableCell>
                        <TableCell className="max-w-64">
                          <p className="truncate text-sm font-medium group-hover:underline">{l.memo ?? l.txn.description ?? l.txn.txnType}</p>
                          {l.availableAt ? (
                            <p className="text-xs text-muted-foreground">
                              {/* Sentinel = event-based hold: release waits for the
                                  courier's collection confirmation, not a date. */}
                              {isHoldSentinel(l.availableAt) ? HOLD_AWAITING_LABEL : `Matures ${fmtDate(l.availableAt)}`}
                            </p>
                          ) : null}
                        </TableCell>
                        <TableCell>
                          <span
                            className={
                              "rounded-full px-2 py-0.5 text-xs font-medium capitalize " +
                              (l.direction === "credit" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700")
                            }
                          >
                            {l.direction}
                          </span>
                        </TableCell>
                        <TableCell
                          className={
                            "text-right tabular-nums " + (l.direction === "credit" ? "text-emerald-600" : "text-rose-600")
                          }
                        >
                          {l.direction === "credit" ? "+" : "−"}
                          {formatMinor(l.amountMinor)}
                        </TableCell>
                        <TableCell className="w-8 text-right text-muted-foreground">
                          <ArrowRight className="h-4 w-4" aria-hidden />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
            <p className="mt-3 text-xs text-muted-foreground">
              Double-entry ledger — every credit has a matching debit somewhere. Click any activity to see the full journal entry and the order, refund or payout behind it.
            </p>
          </CardContent>
        </Card>

        {/* bank accounts */}
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Landmark className="h-4 w-4 text-primary" /> Bank accounts
            </CardTitle>
            <Button variant="outline" size="sm" className="h-8 gap-1" onClick={() => setAddOpen(true)}>
              <Plus className="h-3.5 w-3.5" /> Add
            </Button>
          </CardHeader>
          <CardContent className="space-y-2">
            {(bankAccounts ?? []).length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">No bank account — add one to receive payouts.</p>
            ) : (
              (bankAccounts ?? []).map((a) => (
                <div key={a.id} className="rounded-xl border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-medium">{a.bankName}</p>
                    {a.verified ? <StatusChip status="verified" /> : <StatusChip status="pending" />}
                  </div>
                  <p className="text-xs text-muted-foreground">{a.holderName} · {a.accountNumberMasked}</p>
                  <p className="text-xs text-muted-foreground">Added {fmtDate(a.createdAt)}</p>
                </div>
              ))
            )}
          </CardContent>
        </Card>
      </div>

      {/* payouts */}
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Payouts</CardTitle>
        </CardHeader>
        <CardContent>
          {data.payouts.length === 0 ? (
            <EmptyState title="No payouts yet" hint={`Payout batches run when your available balance clears the minimum (${formatMinor(minPayout)}).`} />
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Reference</TableHead>
                    <TableHead>Method</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead className="text-right">Paid at</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {data.payouts.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-medium">{p.referenceNo}</TableCell>
                      <TableCell className="capitalize">{p.method.replace(/_/g, " ")}</TableCell>
                      <TableCell>
                        <PayoutStatusChip status={p.status} />
                        {/* Failed rows surface the fail/reject-route reason (admin-entered,
                            seller-facing wording — e.g. "bank account closed"; the PSP path
                            writes provider-reported reasons). No stack traces or internal
                            error codes are ever written to this field, so it is safe to show. */}
                        {p.status === "failed" && p.failReason ? (
                          <p className="mt-1 max-w-48 truncate text-[11px] text-muted-foreground" title={p.failReason}>
                            {p.failReason}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatMinor(p.amountMinor)}</TableCell>
                      <TableCell className="text-right text-xs text-muted-foreground">{p.paidAt ? fmtDateTime(p.paidAt) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <AddBankDialog
        open={addOpen}
        onOpenChange={setAddOpen}
        onDone={() => {
          refetchBanks();
          refetch();
        }}
      />

      {requestOpen ? (
        <RequestPayoutDialog
          open={requestOpen}
          onOpenChange={setRequestOpen}
          availableMinor={w.availableMinor}
          minPayoutMinor={minPayout}
          bankAccounts={bankAccounts ?? []}
          onDone={refetch}
        />
      ) : null}

      {/* PLATFORM FEE STAGES (moved from the Overview dashboard in the
          2026-12-11 dashboard redesign — the fee journey infographic and
          live fee-checker stay available to sellers, now under Wallet &
          Payouts where fee money is actually tracked). */}
      <PlatformFeeStagesCard terms={terms} />
    </div>
  );
}

// ---------------------------------------------------- debt settlement (2026-12-14)

/** Negative-balance banner + the active settlement case (submit transfer
 *  proof). The credit itself is admin-verified — this UI only collects the
 *  seller's transfer reference; money never moves from the seller side. */
function DebtSettlementCard({
  availableMinor,
  settlement,
  onSubmitted,
}: {
  availableMinor: number;
  settlement: WalletSettlementRow | null;
  onSubmitted: () => void;
}) {
  const [transferRef, setTransferRef] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  if (availableMinor >= 0 && !settlement) return null;

  const submit = async () => {
    if (!settlement || transferRef.trim().length < 4) return;
    setBusy(true);
    try {
      await apiSend(
        "POST",
        `/api/store/wallet/settlement/${settlement.id}/submit`,
        { transferRef: transferRef.trim(), note: note.trim() || undefined } satisfies SellerSettlementSubmitBody
      );
      toast.success("Transfer reference submitted", {
        description: "NOMOFEE finance will verify it against the bank statement and credit your wallet.",
      });
      setTransferRef("");
      setNote("");
      onSubmitted();
    } catch (e) {
      toast.error("Submission failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Wallet settlement" className="rounded-xl border border-red-200 bg-red-50/50 p-4 dark:border-red-900 dark:bg-red-950/30">
      <div className="flex flex-wrap items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-400">
          <Wallet2 className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1 space-y-2">
          <p className="text-sm font-semibold text-red-800 dark:text-red-300">
            Negative wallet balance — {formatMinor(availableMinor)}
          </p>
          <p className="text-xs text-muted-foreground">
            A clawback, refund or fee recovery made your available balance negative. It offsets your future sales
            automatically — or you can clear it actively: transfer the amount due to NOMOFEE and submit the transfer
            reference below for verification.
          </p>

          {!settlement ? (
            <p className="text-xs text-muted-foreground">
              No settlement case is open right now — NOMOFEE support will open one with the transfer details, or the
              debt clears automatically as new sales come in.
            </p>
          ) : settlement.status === "open" ? (
            <div className="space-y-2 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold">Settle {formatMinor(settlement.amountDueMinor)}</p>
                <Badge variant="outline">Awaiting your transfer</Badge>
              </div>
              {settlement.note ? <p className="text-xs text-muted-foreground">{settlement.note}</p> : null}
              <div className="grid gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor="settle-ref" className="text-xs text-muted-foreground">Transfer reference (4–100 chars)</Label>
                  <Input
                    id="settle-ref"
                    value={transferRef}
                    onChange={(e) => setTransferRef(e.target.value)}
                    placeholder="e.g. MAYBANK TT 240114-8842"
                    className="min-h-[44px]"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="settle-note" className="text-xs text-muted-foreground">Note (optional)</Label>
                  <Input
                    id="settle-note"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder="e.g. transferred from Maybank 5123…"
                    className="min-h-[44px]"
                  />
                </div>
              </div>
              <Button
                className="min-h-[44px]"
                disabled={busy || transferRef.trim().length < 4}
                onClick={() => void submit()}
              >
                {busy ? "Submitting…" : "Submit transfer reference"}
              </Button>
            </div>
          ) : (
            <div className="space-y-1 rounded-lg border bg-card p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold">Settle {formatMinor(settlement.amountDueMinor)}</p>
                <Badge variant="outline">Proof under verification</Badge>
              </div>
              <p className="font-mono text-xs">{settlement.transferRef}</p>
              <p className="text-xs text-muted-foreground">
                Submitted {settlement.submittedAt ? fmtDateTime(settlement.submittedAt) : ""} — NOMOFEE finance will
                verify it against the bank statement and credit your wallet.
              </p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- request payout dialog

function RequestPayoutDialog({
  open,
  onOpenChange,
  availableMinor,
  minPayoutMinor,
  bankAccounts,
  onDone,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  availableMinor: number;
  minPayoutMinor: number;
  bankAccounts: BankAccount[];
  onDone: () => void;
}) {
  // Fresh mount on open (parent conditionally renders it) — defaults to the
  // full available balance without a setState-in-effect.
  const [amountMinor, setAmountMinor] = useState<number | null>(availableMinor);
  const [busy, setBusy] = useState(false);

  const bank = bankAccounts.find((b) => b.verified) ?? bankAccounts[0] ?? null;
  const amount = amountMinor ?? 0;
  const valid = amount >= minPayoutMinor && amount <= availableMinor;

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    const ok = await runMutation(
      () => apiSend<SellerPayoutRequestData>("POST", "/api/store/payouts", { amountMinor: amount } satisfies SellerPayoutRequestBody),
      "Payout request submitted — NOMOFEE finance will review it"
    );
    setBusy(false);
    if (ok) {
      onOpenChange(false);
      onDone();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Request a payout</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="pr-amount">Amount *</Label>
            <MoneyInput id="pr-amount" valueMinor={amountMinor} onChangeMinor={setAmountMinor} placeholder="0.00" />
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Min {formatMinor(minPayoutMinor)}</span>
              <button
                type="button"
                className="font-semibold text-teal-700 hover:underline"
                onClick={() => setAmountMinor(availableMinor)}
              >
                Use full balance ({formatMinor(availableMinor)})
              </button>
            </div>
          </div>
          <div className="rounded-xl border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p className="flex items-center gap-1.5 font-semibold text-foreground">
              <Landmark className="h-3.5 w-3.5" /> Paying to
            </p>
            {bank ? (
              <p className="mt-1">
                {bank.bankName} · {bank.holderName} · {bank.accountNumberMasked}
                {bank.verified ? " (verified)" : " (verification pending)"}
              </p>
            ) : (
              <p className="mt-1">No bank account on file — add one first.</p>
            )}
            <p className="mt-2">
              Your funds stay in the available balance while the request is reviewed. NOMOFEE transfers to this account once approved.
            </p>
          </div>
          <Button onClick={submit} disabled={busy || !valid || !bank} className="w-full min-h-[44px] gap-2">
            {busy ? <Wallet2 className="h-4 w-4 animate-pulse" /> : <Banknote className="h-4 w-4" />}
            Submit request
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- add bank dialog

function AddBankDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [holderName, setHolderName] = useState("");
  const [bankName, setBankName] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const digits = accountNumber.replace(/\s+/g, "");
    if (!holderName.trim() || !bankName || digits.length < 4) {
      return runMutation(() => Promise.reject(new Error("Holder, bank and account number (min 4 digits) are required")), "");
    }
    setBusy(true);
    const ok = await runMutation(
      () => apiSend<BankAccountPublic>("POST", "/api/store/bank-accounts", { holderName: holderName.trim(), bankName, accountNumber } satisfies BankAccountBody),
      "Bank account added — verification by admin pending"
    );
    setBusy(false);
    if (ok) {
      setHolderName("");
      setBankName("");
      setAccountNumber("");
      onOpenChange(false);
      onDone();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Add bank account</DialogTitle>
        </DialogHeader>
        <div className="space-y-3.5">
          <div className="space-y-1.5">
            <Label htmlFor="wa-holder">Account holder name *</Label>
            <Input id="wa-holder" value={holderName} onChange={(e) => setHolderName(e.target.value)} placeholder="Lumina Living Sdn Bhd" />
          </div>
          <div className="space-y-1.5">
            <Label>Bank *</Label>
            <Select value={bankName} onValueChange={setBankName}>
              <SelectTrigger aria-label="Bank">
                <SelectValue placeholder="Select bank" />
              </SelectTrigger>
              <SelectContent>
                {BANKS.map((b) => (
                  <SelectItem key={b} value={b}>{b}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="wa-acc">Account number *</Label>
            <Input
              id="wa-acc"
              inputMode="numeric"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value.replace(/[^0-9\s]/g, ""))}
              placeholder="1622 3810 5543"
            />
          </div>
          <p className="text-xs text-muted-foreground">
            Only the last 4 digits are stored in clear text. Admins verify accounts before payouts run.
          </p>
          <Button onClick={submit} disabled={busy} className="w-full min-h-[44px] gap-2">
            {busy ? <Wallet2 className="h-4 w-4 animate-pulse" /> : <Plus className="h-4 w-4" />} Add account
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------- individual activity page

const TXN_TYPE_LABEL: Record<string, string> = {
  order_paid: "Order payment received",
  gateway_settlement: "Gateway settlement",
  payout_initiated: "Payout initiated",
  payout_confirmed: "Payout confirmed",
  payout_failed: "Payout failed (reversed)",
  refund: "Refund issued",
  admin_adjustment: "Manual adjustment",
};

function LedgerActivityDetail({
  activityId,
  onBack,
  onNavigate,
}: {
  activityId: string;
  onBack: () => void;
  onNavigate: (n: SellerNav) => void;
}) {
  const { data, loading, error } = useApi<SellerWalletActivityData>(`/api/store/wallet/activity/${activityId}`);
  // ADDENDUM #8 — live commission % for the order_paid explainer note.
  const { terms } = useSellerTerms();

  if (loading) return <RowsSkeleton rows={6} />;
  if (error || !data) {
    return (
      <div className="space-y-3">
        <Button variant="ghost" onClick={onBack} className="gap-1.5">
          <ArrowLeft className="h-4 w-4" /> Back to wallet
        </Button>
        <Card><CardContent className="p-6 text-sm text-rose-600">Could not load activity{error ? `: ${error}` : ""}</CardContent></Card>
      </div>
    );
  }

  const { line, txn, walletAmountMinor, related, journal } = data;
  const myDirection = walletAmountMinor >= 0 ? "credit" : "debit";
  const walletAmount = Math.abs(walletAmountMinor);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="ghost" onClick={onBack} className="gap-1.5">
          <ArrowLeft className="h-4 w-4" /> Wallet
        </Button>
        <h2 className="text-lg font-semibold">{TXN_TYPE_LABEL[txn.txnType] ?? txn.txnType}</h2>
        <span
          className={
            "rounded-full px-2 py-0.5 text-xs font-medium capitalize " +
            (myDirection === "credit" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700")
          }
        >
          {myDirection} {formatMinor(walletAmount)}
        </span>
        <span className="text-xs text-muted-foreground">{fmtDateTime(txn.occurredAt)}</span>
      </div>

      {/* what is this activity about */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <ReceiptText className="h-4 w-4 text-primary" /> Activity summary
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm">{txn.description ?? line.memo ?? "—"}</p>
          <div className="grid gap-x-8 gap-y-2 text-sm sm:grid-cols-2">
            <div className="flex justify-between gap-4 sm:block">
              <span className="text-xs text-muted-foreground">Effect on your available balance</span>
              <p className={"font-semibold tabular-nums " + (myDirection === "credit" ? "text-emerald-600" : "text-rose-600")}>
                {myDirection === "credit" ? "+" : "−"}
                {formatMinor(walletAmount)}
              </p>
            </div>
            <div className="flex justify-between gap-4 sm:block">
              <span className="text-xs text-muted-foreground">Clearing hold</span>
              <p className="font-medium">
                {isHoldSentinel(line.availableAt)
                  ? HOLD_AWAITING_LABEL
                  : line.availableAt
                    ? `Matures ${fmtDate(line.availableAt)}`
                    : "No hold — immediately available"}
              </p>
            </div>
            <div className="flex justify-between gap-4 sm:block">
              <span className="text-xs text-muted-foreground">Recorded at</span>
              <p className="font-medium">{fmtDateTime(line.createdAt)}</p>
            </div>
            <div className="flex justify-between gap-4 sm:block">
              <span className="text-xs text-muted-foreground">Journal reference</span>
              <p className="font-mono text-xs">{txn.id.slice(-8).toUpperCase()}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* related business object — the "why" behind this activity */}
      {related ? (
        <Card className="border-primary/30">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <Banknote className="h-4 w-4 text-primary" /> What this activity belongs to
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {related.kind === "order" ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">
                    {txn.txnType === "refund" ? "Refund for order " : "Order "}
                    {related.orderNumber}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {related.itemCount} item{related.itemCount === 1 ? "" : "s"} · {formatMinor(related.totalMinor)} · placed {fmtDateTime(related.placedAt)}
                  </p>
                </div>
                <StatusChip status={related.status} />
                <Button
                  size="sm"
                  variant="outline"
                  className="ml-auto gap-1.5"
                  onClick={() => onNavigate({ view: "orders", orderId: related.orderId })}
                >
                  View order <ArrowRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            ) : related.kind === "payout" ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">Payout {related.referenceNo}</p>
                  <p className="text-xs text-muted-foreground">
                    {related.method.replace(/_/g, " ")} · {formatMinor(related.amountMinor)}
                    {related.paidAt ? ` · paid ${fmtDateTime(related.paidAt)}` : ""}
                  </p>
                </div>
                <PayoutStatusChip status={related.status} />
              </div>
            ) : related.kind === "settlement" ? (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">Gateway settlement</p>
                  <p className="text-xs text-muted-foreground">Bank reference {related.reference} — money moved from the gateway to NOMOFEE's bank account.</p>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <div className="min-w-0">
                  <p className="text-sm font-semibold">Manual wallet adjustment</p>
                  <p className="text-xs text-muted-foreground">Posted by a NOMOFEE admin against your wallet. See the journal below for the reason.</p>
                </div>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              {txn.txnType === "refund"
                ? "This debit reduced your balance because the order was refunded to the shopper."
                : txn.txnType === "order_paid"
                  ? `This credit is the seller net from the order after the ${terms ? platformFeePhrase(terms) : ""} platform commission and any clearing hold.`
                  : "Follow the journal entries below for the full money movement."}
            </p>
          </CardContent>
        </Card>
      ) : null}

      {/* double-entry journal */}
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2 text-sm">
            <ShieldCheck className="h-4 w-4 text-primary" /> Journal entries (double-entry)
          </CardTitle>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Account</TableHead>
                <TableHead>Direction</TableHead>
                <TableHead className="text-right">Amount</TableHead>
                <TableHead>Memo</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {journal.map((j) => (
                <TableRow key={j.id} className={j.isMine ? "bg-teal-50/60 dark:bg-teal-950/30" : undefined}>
                  <TableCell className="max-w-52">
                    <p className="truncate font-mono text-xs">{j.accountCode}</p>
                    {j.isMine ? <p className="text-[11px] font-medium text-teal-700 dark:text-teal-300">Your wallet</p> : null}
                  </TableCell>
                  <TableCell>
                    <span
                      className={
                        "rounded-full px-2 py-0.5 text-xs font-medium capitalize " +
                        (j.direction === "credit" ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700")
                      }
                    >
                      {j.direction}
                    </span>
                  </TableCell>
                  <TableCell className={"text-right tabular-nums " + (j.direction === "credit" ? "text-emerald-600" : "text-rose-600")}>
                    {j.direction === "credit" ? "+" : "−"}
                    {formatMinor(j.amountMinor)}
                  </TableCell>
                  <TableCell className="max-w-56 text-xs text-muted-foreground">
                    <span className="line-clamp-2">{j.memo ?? "—"}</span>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-3 text-xs text-muted-foreground">
            Every transaction balances: total debits = total credits. Highlighted rows are the legs on your wallet.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
