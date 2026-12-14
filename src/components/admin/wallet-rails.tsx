"use client";
// ============================================================================
// MONEY-CONTROL RAILS (2026-12-14 wallet-adjustment gap hardening):
//   • AdjustmentApprovalsView — the maker-checker queue (Admin → Finance →
//     "Adjustment approvals"). A pending request posts ONLY when a SECOND
//     finance admin approves; the requester sees a Withdraw affordance
//     instead (the API enforces both rules server-side).
//   • DebtSettlementsView — the negative-balance settlement queue. Admin
//     opened the case (from the Wallets view on a negative wallet), the
//     seller submitted a transfer reference (seller wallet page), finance
//     verifies + credits here with an audited T6 debt_settlement.
// All actions are cap-gated server-side (payouts.manage + MFA); this UI only
// shapes the request.
// ============================================================================
import { useState } from "react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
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
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { formatMinor, toMinor } from "@/lib/money";
import { cn } from "@/lib/utils";
import { WALLET_ADJUST_REASON_LABELS } from "@/lib/wallet-adjustments";
import { useApp } from "@/lib/app-store";
import { apiSend, useApi } from "./use-api";
import { EmptyState, ErrorState, Money, PageHeader, StatusChip, TableSkeleton, fmtDT, timeAgo } from "./ui-bits";
import type {
  AdminWalletAdjustApproveData,
  AdminWalletAdjustRequestRow,
  AdminWalletAdjustmentsData,
  AdminWalletAdjustRejectBody,
  AdminWalletSettlementRow,
  AdminWalletSettlementsData,
  AdminSettlementVerifyBody,
} from "@/lib/types/api-contract";

/* ----------------------------------------------- Adjustment approvals */

export function AdjustmentApprovalsView() {
  const admin = useApp((s) => s.me.loaded && s.me.admin ? s.me.admin : null);
  const [tab, setTab] = useState("pending");
  const listUrl = tab === "pending" ? "/api/admin/wallet-adjustments?status=pending" : "/api/admin/wallet-adjustments?status=all";
  const { data, error, loading, refetch } = useApi<AdminWalletAdjustmentsData>(listUrl);
  const rows = data?.items ?? [];

  const [approveTarget, setApproveTarget] = useState<AdminWalletAdjustRequestRow | null>(null);
  const [rejectTarget, setRejectTarget] = useState<AdminWalletAdjustRequestRow | null>(null);

  const withdraw = async (r: AdminWalletAdjustRequestRow) => {
    try {
      await apiSend(`/api/admin/wallet-adjustments/${r.id}/cancel`, "POST", {});
      toast.success("Request withdrawn", { description: "Your pending adjustment was cancelled — no money moved." });
      void refetch();
    } catch (e) {
      toast.error("Withdraw failed", { description: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Adjustment approvals"
        description="Dual control for large wallet adjustments — a request posts only when a SECOND finance admin approves it."
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="h-auto">
          <TabsTrigger value="pending" className="min-h-[44px]">Pending</TabsTrigger>
          <TabsTrigger value="history" className="min-h-[44px]">History</TabsTrigger>
        </TabsList>
        <TabsContent value="pending" className="mt-4">
          <RequestTable
            rows={rows}
            loading={loading}
            error={error}
            emptyHint="No pending adjustment requests."
            adminEmail={admin?.email}
            onApprove={setApproveTarget}
            onReject={setRejectTarget}
            onWithdraw={(r) => void withdraw(r)}
            onRetry={() => void refetch()}
          />
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <RequestTable
            rows={rows}
            loading={loading}
            error={error}
            emptyHint="No adjustment requests yet."
            adminEmail={admin?.email}
            history
            onApprove={setApproveTarget}
            onReject={setRejectTarget}
            onWithdraw={(r) => void withdraw(r)}
            onRetry={() => void refetch()}
          />
        </TabsContent>
      </Tabs>

      <ApproveDialog
        request={approveTarget}
        onClose={() => setApproveTarget(null)}
        onDone={() => { setApproveTarget(null); void refetch(); }}
      />
      <RejectDialog
        request={rejectTarget}
        onClose={() => setRejectTarget(null)}
        onDone={() => { setRejectTarget(null); void refetch(); }}
      />
    </div>
  );
}

function RequestTable({
  rows, loading, error, emptyHint, adminEmail, history, onApprove, onReject, onWithdraw, onRetry,
}: {
  rows: AdminWalletAdjustRequestRow[];
  loading: boolean;
  error: string | null;
  emptyHint: string;
  adminEmail?: string;
  history?: boolean;
  onApprove: (r: AdminWalletAdjustRequestRow) => void;
  onReject: (r: AdminWalletAdjustRequestRow) => void;
  onWithdraw: (r: AdminWalletAdjustRequestRow) => void;
  onRetry: () => void;
}) {
  return (
    <Card className="py-0">
      <CardContent className="p-4">
        {error ? (
          <ErrorState message={error} onRetry={onRetry} />
        ) : loading ? (
          <TableSkeleton rows={4} cols={6} />
        ) : rows.length === 0 ? (
          <EmptyState title="Nothing here" hint={emptyHint} />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Seller</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead className="hidden md:table-cell">Case link</TableHead>
                  <TableHead className="hidden lg:table-cell">Requested</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const mine = adminEmail !== undefined && r.requestedByEmail === adminEmail;
                  const decidable = r.status === "pending" && !mine;
                  return (
                    <TableRow key={r.id}>
                      <TableCell>
                        <p className="font-medium">{r.wallet?.seller?.displayName ?? "Wallet"}</p>
                        <p className="text-xs text-muted-foreground">{r.wallet?.seller?.email ?? r.walletId}</p>
                      </TableCell>
                      <TableCell className="text-right">
                        <Money minor={r.amountMinor} bold className={cn(r.direction === "debit" && "text-red-600 dark:text-red-400")} />
                        <p className="text-[11px] text-muted-foreground">{r.direction}{r.allowNegative ? " · may go negative" : ""}</p>
                      </TableCell>
                      <TableCell className="max-w-[240px]">
                        <Badge variant="outline" className="mb-1">{WALLET_ADJUST_REASON_LABELS[r.reasonCode as keyof typeof WALLET_ADJUST_REASON_LABELS] ?? r.reasonCode}</Badge>
                        <p className="truncate text-xs text-muted-foreground">{r.reason}</p>
                      </TableCell>
                      <TableCell className="hidden text-xs md:table-cell">
                        {r.refType ? `${r.refType} · ${r.refId?.slice(0, 10)}…` : "—"}
                      </TableCell>
                      <TableCell className="hidden text-xs lg:table-cell">
                        <p>{r.requestedByEmail}</p>
                        <p className="text-muted-foreground">{timeAgo(r.createdAt)}</p>
                        {history && r.status !== "pending" ? (
                          <p className="mt-1">
                            <StatusChip status={r.status} className="text-[10px]" />
                            {r.decidedByEmail ? <span className="ml-1 text-muted-foreground">by {r.decidedByEmail}</span> : null}
                          </p>
                        ) : null}
                      </TableCell>
                      <TableCell className="text-right">
                        {r.status === "pending" ? (
                          <div className="flex justify-end gap-2">
                            {mine ? (
                              <Button size="sm" variant="outline" className="min-h-[44px] sm:min-h-0" onClick={() => onWithdraw(r)}>Withdraw</Button>
                            ) : (
                              <>
                                <Button size="sm" variant="outline" className="min-h-[44px] sm:min-h-0" onClick={() => onReject(r)}>Reject…</Button>
                                <Button size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onApprove(r)}>Approve…</Button>
                              </>
                            )}
                          </div>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ApproveDialog({ request, onClose, onDone }: { request: AdminWalletAdjustRequestRow | null; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!request) return;
    setBusy(true);
    try {
      const res = await apiSend<AdminWalletAdjustApproveData>(`/api/admin/wallet-adjustments/${request.id}/approve`, "POST", { note: note.trim() || undefined });
      toast.success("Adjustment approved & posted", {
        description: `${request.direction === "credit" ? "Credited" : "Debited"} ${formatMinor(request.amountMinor)} — T6 ${res.txnId.slice(0, 8)}… posted by the checker path.`,
      });
      setNote("");
      onDone();
    } catch (e) {
      toast.error("Approval failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={request !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Approve adjustment</DialogTitle>
          <DialogDescription>
            {request ? `${request.direction === "credit" ? "Credit" : "Debit"} ${formatMinor(request.amountMinor)} to ${request.wallet?.seller?.displayName ?? "the seller"} — requested by ${request.requestedByEmail}.` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm">
          <p className="text-muted-foreground">{request?.reason}</p>
          <p className="text-xs text-muted-foreground">Approving posts the ledger transaction immediately (same audited path as a direct adjustment). This cannot be undone — a reversal is a new transaction.</p>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Note (optional, audited)</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. verified against dispute #88" className="min-h-[44px]" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="min-h-[44px] sm:min-h-0">Cancel</Button>
          <Button onClick={() => void submit()} disabled={busy} className="min-h-[44px] sm:min-h-0">{busy ? "Posting…" : "Approve & post"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RejectDialog({ request, onClose, onDone }: { request: AdminWalletAdjustRequestRow | null; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!request || !note.trim()) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/wallet-adjustments/${request.id}/reject`, "POST", { note: note.trim() } satisfies AdminWalletAdjustRejectBody);
      toast.success("Request rejected", { description: "The requester can re-file if the situation changes." });
      setNote("");
      onDone();
    } catch (e) {
      toast.error("Rejection failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={request !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Reject adjustment</DialogTitle>
          <DialogDescription>A rejection reason is mandatory — it becomes part of the audit trail.</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Reason (required)</Label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. request duplicates dispute refund" className="min-h-[44px]" />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="min-h-[44px] sm:min-h-0">Cancel</Button>
          <Button variant="destructive" onClick={() => void submit()} disabled={busy || !note.trim()} className="min-h-[44px] sm:min-h-0">{busy ? "Rejecting…" : "Reject"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ----------------------------------------------- Debt settlements */

export function DebtSettlementsView() {
  const [tab, setTab] = useState("active");
  const listUrl = tab === "active" ? "/api/admin/wallet-settlements?status=active" : "/api/admin/wallet-settlements?status=all";
  const { data, error, loading, refetch } = useApi<AdminWalletSettlementsData>(listUrl);
  const rows = data?.items ?? [];

  const [verifyTarget, setVerifyTarget] = useState<AdminWalletSettlementRow | null>(null);
  const [rejectTarget, setRejectTarget] = useState<AdminWalletSettlementRow | null>(null);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Debt settlements"
        description="Negative seller wallets — verify the seller's transfer proof and credit the wallet with an audited debt_settlement adjustment."
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="h-auto">
          <TabsTrigger value="active" className="min-h-[44px]">Active</TabsTrigger>
          <TabsTrigger value="history" className="min-h-[44px]">History</TabsTrigger>
        </TabsList>
        <TabsContent value="active" className="mt-4">
          <SettlementTable rows={rows} loading={loading} error={error} onVerify={setVerifyTarget} onReject={setRejectTarget} onRetry={() => void refetch()} />
        </TabsContent>
        <TabsContent value="history" className="mt-4">
          <SettlementTable rows={rows} loading={loading} error={error} onVerify={setVerifyTarget} onReject={setRejectTarget} onRetry={() => void refetch()} />
        </TabsContent>
      </Tabs>

      <VerifyDialog
        settlement={verifyTarget}
        onClose={() => setVerifyTarget(null)}
        onDone={() => { setVerifyTarget(null); void refetch(); }}
      />
      <SettlementRejectDialog
        settlement={rejectTarget}
        onClose={() => setRejectTarget(null)}
        onDone={() => { setRejectTarget(null); void refetch(); }}
      />
    </div>
  );
}

function SettlementTable({
  rows, loading, error, onVerify, onReject, onRetry,
}: {
  rows: AdminWalletSettlementRow[];
  loading: boolean;
  error: string | null;
  onVerify: (s: AdminWalletSettlementRow) => void;
  onReject: (s: AdminWalletSettlementRow) => void;
  onRetry: () => void;
}) {
  return (
    <Card className="py-0">
      <CardContent className="p-4">
        {error ? (
          <ErrorState message={error} onRetry={onRetry} />
        ) : loading ? (
          <TableSkeleton rows={4} cols={6} />
        ) : rows.length === 0 ? (
          <EmptyState title="No settlement cases" hint="Open one from Wallets on a negative-balance seller." />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Seller</TableHead>
                  <TableHead className="text-right">Amount due</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden md:table-cell">Transfer ref</TableHead>
                  <TableHead className="hidden lg:table-cell">Submitted</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>
                      <p className="font-medium">{s.wallet?.seller?.displayName ?? "Wallet"}</p>
                      <p className="text-xs text-muted-foreground">{s.wallet?.seller?.email ?? s.walletId}</p>
                    </TableCell>
                    <TableCell className="text-right"><Money minor={s.amountDueMinor} bold /></TableCell>
                    <TableCell><StatusChip status={s.status} /></TableCell>
                    <TableCell className="hidden max-w-[160px] truncate font-mono text-xs md:table-cell">{s.transferRef ?? "—"}</TableCell>
                    <TableCell className="hidden text-xs lg:table-cell">{s.submittedAt ? fmtDT(s.submittedAt) : "—"}</TableCell>
                    <TableCell className="text-right">
                      {s.status === "open" || s.status === "submitted" ? (
                        <div className="flex justify-end gap-2">
                          <Button size="sm" variant="outline" className="min-h-[44px] sm:min-h-0" onClick={() => onReject(s)}>Reject…</Button>
                          <Button size="sm" className="min-h-[44px] sm:min-h-0" onClick={() => onVerify(s)}>Verify & credit…</Button>
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {s.status === "credited" ? `credited ${formatMinor(s.creditAmountMinor ?? 0)}` : s.status}
                        </p>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function VerifyDialog({ settlement, onClose, onDone }: { settlement: AdminWalletSettlementRow | null; onClose: () => void; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!settlement) return;
    setBusy(true);
    try {
      const body: AdminSettlementVerifyBody = { note: note.trim() || undefined };
      if (amount.trim()) body.creditAmountMinor = toMinor(amount);
      const res = await apiSend<AdminWalletSettlementRow>(`/api/admin/wallet-settlements/${settlement.id}/verify`, "POST", body);
      toast.success("Settlement verified & credited", { description: `${formatMinor(res.creditAmountMinor ?? 0)} credited — debt settlement T6 posted.` });
      setAmount("");
      setNote("");
      onDone();
    } catch (e) {
      toast.error("Verification failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={settlement !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Verify settlement & credit</DialogTitle>
          <DialogDescription>
            {settlement ? `${settlement.wallet?.seller?.displayName ?? "Seller"} · amount due ${formatMinor(settlement.amountDueMinor)} · proof: ${settlement.transferRef ?? "no reference submitted"}` : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 text-sm">
          <p className="text-xs text-muted-foreground">Confirm the bank transfer against your statement, then credit the wallet. The credit may be LESS than the amount due (e.g. sales partially offset the debt) — never more.</p>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Credit amount (RM) — default full amount due</Label>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={settlement ? (settlement.amountDueMinor / 100).toFixed(2) : "0.00"} className="min-h-[44px]" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground">Note (optional, audited)</Label>
            <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. matched bank statement row" className="min-h-[44px]" />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="min-h-[44px] sm:min-h-0">Cancel</Button>
          <Button onClick={() => void submit()} disabled={busy} className="min-h-[44px] sm:min-h-0">{busy ? "Verifying…" : "Verify & credit"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function SettlementRejectDialog({ settlement, onClose, onDone }: { settlement: AdminWalletSettlementRow | null; onClose: () => void; onDone: () => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!settlement || !note.trim()) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/wallet-settlements/${settlement.id}/reject`, "POST", { note: note.trim() });
      toast.success("Settlement case closed", { description: "No money moved — the seller's wallet keeps its negative balance." });
      setNote("");
      onDone();
    } catch (e) {
      toast.error("Rejection failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={settlement !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Close settlement case</DialogTitle>
          <DialogDescription>A reason is mandatory — it becomes part of the audit trail.</DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label className="text-xs text-muted-foreground">Reason (required)</Label>
          <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. transfer proof not found on statement" className="min-h-[44px]" />
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy} className="min-h-[44px] sm:min-h-0">Cancel</Button>
          <Button variant="destructive" onClick={() => void submit()} disabled={busy || !note.trim()} className="min-h-[44px] sm:min-h-0">{busy ? "Closing…" : "Close case"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
