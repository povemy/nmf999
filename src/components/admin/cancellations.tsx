"use client";

// ============================================================================
// ADMIN CANCELLATIONS CONSOLE (missed-fulfilment queue — returns spec §5.1-C4b
// / fulfilment spec §4.3, 2026-12-12 build).
//  • CancellationsView — the admin-review queue for buyer cancellation
//    requests on orders whose seller missed the fulfilment commitment. The
//    core of the view is the COURIER VERIFICATION PANEL: collection evidence
//    by source (genuine courier webhook vs mock sync vs synthetic backfill —
//    backfill NEVER counts as collection evidence) so the admin can adjudicate
//    before moving money.
//  • The interlock card is the honesty display for the C1 instant-refund
//    path: auto-refund is only effective on mock rails (kill switch ON and no
//    real PSP active); with a real PSP it is suspended and every refund is
//    filed for admin processing.
//  • Money moves ONLY on the admin's explicit confirmation here — never
//    automatically (POST /api/admin/cancellations/{id}/resolve).
// ============================================================================

import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Clock,
  MessageSquare,
  PackageCheck,
  RefreshCw,
  Truck,
  Zap,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { formatMinor } from "@/lib/money";
import { ApiError, apiSend, useApi } from "./use-api";
import {
  ConfirmDialog,
  EmptyState,
  ErrorState,
  PageHeader,
  StatusChip,
  TableSkeleton,
  TONE_CLASS,
  fmtDT,
} from "./ui-bits";

/* ----------------------------------------------------------------- types */

type ShipmentEventRow = {
  status: string;
  description: string | null;
  location: string | null;
  occurredAt: string;
  source: string;
};

type Verification = {
  paidAt: string | null;
  fulfilledAt: string | null;
  shippedAt: string | null;
  cancelEligibleAt: string | null;
  acknowledgementDueAt: string | null;
  fulfilmentDueAt: string | null;
  lateCollectionDueAt: string | null;
  collectedAt: string | null;
  collectionConfirmed: boolean;
  trackingNumber: string | null;
  trackingProvider: string | null;
  shipment: {
    status: string;
    providerId: string | null;
    awbNumber: string | null;
    courierName: string | null;
    bookedAt: string | null;
    pickedUpAt: string | null;
    deliveredAt: string | null;
    lastSyncedAt: string | null;
    events: ShipmentEventRow[];
  } | null;
};

type CancellationRow = {
  id: string;
  orderNumber: string;
  orderId: string;
  status: "admin_review" | "requested" | "info_requested";
  queueKind: "admin_review" | "graduated" | "seller_review";
  adminEligible: boolean;
  buyerEmail: string | null;
  orderStatus: string | null;
  orderTotalMinor: number | null;
  currency: string;
  storeName: string | null;
  sellerEmail: string | null;
  createdAt: string;
  verification: Verification | null;
  messages: { senderType: string; senderName: string; body: string; createdAt: string }[];
};

type Interlock = {
  killSwitchSetting: boolean;
  realPspActive: boolean;
  autoProcessEffective: boolean;
  reason: "kill_switch_off" | "real_psp_active" | null;
};

type CancellationsPayload = { cancellations: CancellationRow[]; interlock: Interlock };

/* ------------------------------------------------------------ queue meta */

const QUEUE_META: Record<CancellationRow["queueKind"], { label: string; className: string }> = {
  admin_review: { label: "NOMOFEE review", className: TONE_CLASS.red },
  graduated: { label: "Seller review — now eligible", className: TONE_CLASS.amber },
  seller_review: { label: "Seller review", className: TONE_CLASS.slate },
};

/** Shipment-event source chips — the honesty layer of the verification panel:
 *  a synthetic backfill event is visually distinct and NEVER counts as
 *  collection evidence (tooltip says exactly that). */
function SourceChip({ source }: { source: string }) {
  if (source === "backfill") {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="outline" className={cn(TONE_CLASS.amber, "cursor-help")}>synthetic backfill</Badge>
        </TooltipTrigger>
        <TooltipContent>Never counts as collection evidence</TooltipContent>
      </Tooltip>
    );
  }
  const meta =
    source === "courier_webhook"
      ? { label: "courier", className: TONE_CLASS.teal }
      : source === "mock_sync"
        ? { label: "mock courier", className: TONE_CLASS.slate }
        : source === "system"
          ? { label: "system", className: TONE_CLASS.gray }
          : { label: source, className: TONE_CLASS.slate };
  return <Badge variant="outline" className={meta.className}>{meta.label}</Badge>;
}

/** Deadline fact: was the cancellation-eligibility window crossed vs now? */
function eligibilityChip(cancelEligibleAt: string | null) {
  if (!cancelEligibleAt) return <span className="text-xs text-muted-foreground">no eligibility window recorded</span>;
  const t = new Date(cancelEligibleAt).getTime();
  if (Number.isNaN(t)) return <span className="text-xs text-muted-foreground">{fmtDT(cancelEligibleAt)}</span>;
  return Date.now() >= t ? (
    <Badge variant="outline" className={TONE_CLASS.teal}>crossed {fmtDT(cancelEligibleAt)} — protection engaged</Badge>
  ) : (
    <Badge variant="outline" className={TONE_CLASS.amber}>not crossed — opens {fmtDT(cancelEligibleAt)}</Badge>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-0.5">
      <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">{label}</p>
      <div className="text-xs">{children}</div>
    </div>
  );
}

/* ------------------------------------------------------------ main view */

export function CancellationsView() {
  const list = useApi<CancellationsPayload>("/api/admin/cancellations");
  const [active, setActive] = useState<CancellationRow | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectNote, setRejectNote] = useState("");
  const [busy, setBusy] = useState(false);
  // 409 COLLECTION_CONFIRMED — the courier confirmed collection since the
  // panel was rendered; surfaced prominently instead of a bare toast.
  const [conflict, setConflict] = useState<string | null>(null);

  const rows = list.data?.cancellations ?? [];
  const interlock = list.data?.interlock ?? null;

  const openDetail = (c: CancellationRow) => {
    setActive(c);
    setConflict(null);
    setRejectNote("");
  };

  const closeDetail = () => {
    setActive(null);
    setConfirmOpen(false);
    setRejectOpen(false);
    setConflict(null);
    setRejectNote("");
  };

  const handleResolveError = (e: unknown) => {
    const msg = e instanceof Error ? e.message : "Resolution failed";
    if (e instanceof ApiError && e.code === "COLLECTION_CONFIRMED") {
      setConflict(msg);
      void list.refetch(); // server state moved — refresh the queue data
    }
    toast.error(msg);
  };

  const resolveCancelRefund = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await apiSend<{ refund?: { status?: string; degradedReason?: string | null } }>(
        `/api/admin/cancellations/${active.id}/resolve`,
        "POST",
        { outcome: "cancel_refund" }
      );
      toast.success(
        res.refund?.status === "processed"
          ? "Order cancelled — refund processed"
          : "Order cancelled — refund filed for admin processing"
      );
      closeDetail();
      void list.refetch();
    } catch (e) {
      handleResolveError(e);
    } finally {
      setBusy(false);
    }
  };

  const rejectCancellation = async () => {
    if (!active) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/cancellations/${active.id}/resolve`, "POST", {
        outcome: "reject",
        note: rejectNote.trim(),
      });
      toast.success("Cancellation rejected — the buyer has been informed");
      closeDetail();
      void list.refetch();
    } catch (e) {
      handleResolveError(e);
    } finally {
      setBusy(false);
    }
  };

  const adminResolvable = active?.queueKind === "admin_review" || active?.queueKind === "graduated";

  return (
    <div className="space-y-4">
      <PageHeader
        title="Cancellations"
        description="Missed-fulfilment cancellation requests. Money moves only on your explicit confirmation — never automatically."
      />

      {/* ---------------------------------------------------- interlock card */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base">
            <Zap className="h-4 w-4 text-amber-500" /> Instant-refund interlock (pre-packing self-cancels)
          </CardTitle>
          <CardDescription>
            Live state of the buyer self-cancel instant-refund path. With a real PSP connected it is suspended — every
            refund is filed for admin processing instead of moving automatically.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 p-4 pt-0 sm:grid-cols-3 sm:p-6 sm:pt-0">
          <div className="space-y-1">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Kill-switch setting</p>
            {interlock ? (
              <Badge variant="outline" className={interlock.killSwitchSetting ? TONE_CLASS.teal : TONE_CLASS.amber}>
                {interlock.killSwitchSetting ? "on (instant refund enabled)" : "off"}
              </Badge>
            ) : (
              <span className="text-xs text-muted-foreground">loading…</span>
            )}
          </div>
          <div className="space-y-1">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Real PSP</p>
            {interlock ? (
              <Badge variant="outline" className={interlock.realPspActive ? TONE_CLASS.amber : TONE_CLASS.slate}>
                {interlock.realPspActive ? "active" : "not active (mock rails)"}
              </Badge>
            ) : (
              <span className="text-xs text-muted-foreground">loading…</span>
            )}
          </div>
          <div className="space-y-1.5">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">Effective state</p>
            {interlock ? (
              interlock.autoProcessEffective ? (
                <p className={cn("rounded-lg border px-2.5 py-1.5 text-xs font-semibold", TONE_CLASS.teal)}>
                  auto-refund active (mock rails)
                </p>
              ) : (
                <p className={cn("rounded-lg border px-2.5 py-1.5 text-xs font-semibold", TONE_CLASS.amber)}>
                  auto-refund suspended — {interlock.reason === "real_psp_active" ? "real PSP active" : "kill-switch off"}
                </p>
              )
            ) : (
              <span className="text-xs text-muted-foreground">loading…</span>
            )}
          </div>
        </CardContent>
      </Card>

      {/* ------------------------------------------------------- queue table */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <PackageCheck className="h-4 w-4" /> Cancellation requests
            </CardTitle>
            <Button variant="outline" size="sm" className="min-h-[44px] gap-1.5 sm:min-h-0" onClick={() => void list.refetch()}>
              <RefreshCw className="h-3.5 w-3.5" /> Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.error ? (
            <ErrorState message={list.error} onRetry={list.refetch} />
          ) : list.loading ? (
            <TableSkeleton rows={6} cols={6} />
          ) : rows.length === 0 ? (
            <EmptyState
              title="No cancellation requests"
              hint="Missed-fulfilment cancellations awaiting NOMOFEE review appear here, with courier collection evidence."
            />
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Queue</TableHead>
                    <TableHead>Store / seller</TableHead>
                    <TableHead>Buyer</TableHead>
                    <TableHead>Requested</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell>
                        <p className="font-medium">{c.orderNumber}</p>
                        <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                          {c.orderStatus ? <StatusChip status={c.orderStatus} /> : null}
                          <span className="tabular-nums">
                            {c.orderTotalMinor != null ? formatMinor(c.orderTotalMinor, c.currency) : "—"}
                          </span>
                        </p>
                      </TableCell>
                      <TableCell>
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Badge variant="outline" className={QUEUE_META[c.queueKind].className}>
                              {QUEUE_META[c.queueKind].label}
                            </Badge>
                          </TooltipTrigger>
                          <TooltipContent className="max-w-xs">
                            {c.queueKind === "admin_review"
                              ? "Missed-fulfilment path — no seller approval needed; the admin resolves here."
                              : c.queueKind === "graduated"
                                ? "Started as a seller review, but the order has since crossed its cancellation-eligibility deadline — the admin can resolve it here."
                                : "Still waiting on the seller — not admin-resolvable yet."}
                          </TooltipContent>
                        </Tooltip>
                      </TableCell>
                      <TableCell className="text-xs">
                        <p>{c.storeName ?? "—"}</p>
                        <p className="text-muted-foreground">{c.sellerEmail ?? ""}</p>
                      </TableCell>
                      <TableCell className="max-w-44 truncate text-xs" title={c.buyerEmail ?? ""}>{c.buyerEmail ?? "—"}</TableCell>
                      <TableCell className="text-xs">{fmtDT(c.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" className="min-h-[44px] sm:min-h-0" onClick={() => openDetail(c)}>
                          Review
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ------------------------------------------------------ detail dialog */}
      <Dialog open={!!active} onOpenChange={(o) => !o && closeDetail()}>
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">
              Cancellation review — {active?.orderNumber}
              {active ? <Badge variant="outline" className={QUEUE_META[active.queueKind].className}>{QUEUE_META[active.queueKind].label}</Badge> : null}
            </DialogTitle>
            <DialogDescription>
              Verify the courier collection evidence below before resolving. Money moves only on your explicit
              confirmation.
            </DialogDescription>
          </DialogHeader>
          {active ? (
            <div className="space-y-4">
              {/* order summary */}
              <div className="rounded-lg border bg-muted/20 p-3 text-xs">
                <p>
                  <span className="font-medium">Order:</span> {active.orderNumber}
                  {active.orderStatus ? <> · <StatusChip status={active.orderStatus} /></> : null}
                </p>
                <p className="mt-1">
                  <span className="font-medium">Total:</span>{" "}
                  <span className="tabular-nums">
                    {active.orderTotalMinor != null ? formatMinor(active.orderTotalMinor, active.currency) : "—"}
                  </span>
                  {" · "}
                  <span className="font-medium">Requested:</span> {fmtDT(active.createdAt)}
                </p>
                <p className="mt-1">
                  <span className="font-medium">Store:</span> {active.storeName ?? "—"}
                  {active.sellerEmail ? ` (${active.sellerEmail})` : ""}
                  {" · "}
                  <span className="font-medium">Buyer:</span> {active.buyerEmail ?? "—"}
                </p>
              </div>

              {/* ---------------------------------- courier verification panel */}
              <Card className="py-0">
                <CardHeader className="px-4 pt-4">
                  <CardTitle className="flex items-center gap-2 text-base">
                    <Truck className="h-4 w-4" /> Courier verification
                  </CardTitle>
                  <CardDescription>
                    Collection evidence by source. Synthetic backfill events never count as collection evidence.
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-4 p-4 pt-0">
                  {active.verification ? (
                    <>
                      <div>
                        {active.verification.collectionConfirmed ? (
                          <Badge variant="outline" className={cn(TONE_CLASS.red, "px-3 py-1.5 text-sm font-bold")}>
                            Collection CONFIRMED
                          </Badge>
                        ) : (
                          <Badge variant="outline" className={cn(TONE_CLASS.teal, "px-3 py-1.5 text-sm font-bold")}>
                            Not collected
                          </Badge>
                        )}
                      </div>

                      <div className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
                        <Fact label="Cancellation eligibility (deadline vs now)">
                          {eligibilityChip(active.verification.cancelEligibleAt)}
                        </Fact>
                        <Fact label="Fulfilment due">
                          <span className="flex items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                            {fmtDT(active.verification.fulfilmentDueAt)}
                          </span>
                        </Fact>
                        <Fact label="Late-collection due">
                          <span className="flex items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                            {fmtDT(active.verification.lateCollectionDueAt)}
                          </span>
                        </Fact>
                        <Fact label="Collected at">{fmtDT(active.verification.collectedAt)}</Fact>
                        <Fact label="Tracking">
                          {active.verification.trackingNumber ? (
                            <span className="font-mono">
                              {active.verification.trackingNumber}
                              {active.verification.trackingProvider ? ` · ${active.verification.trackingProvider}` : ""}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </Fact>
                        <Fact label="Paid / fulfilled / shipped">
                          <span className="text-muted-foreground">
                            {fmtDT(active.verification.paidAt)} / {fmtDT(active.verification.fulfilledAt)} /{" "}
                            {fmtDT(active.verification.shippedAt)}
                          </span>
                        </Fact>
                      </div>

                      {active.verification.shipment ? (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <StatusChip status={active.verification.shipment.status} />
                            {active.verification.shipment.courierName ? (
                              <span className="text-muted-foreground">via {active.verification.shipment.courierName}</span>
                            ) : null}
                            {active.verification.shipment.awbNumber ? (
                              <span className="font-mono text-muted-foreground">AWB {active.verification.shipment.awbNumber}</span>
                            ) : null}
                            <span className="text-muted-foreground">
                              last synced {fmtDT(active.verification.shipment.lastSyncedAt)}
                            </span>
                          </div>
                          {active.verification.shipment.events.length > 0 ? (
                            <ol className="relative ml-2 space-y-3 border-l pl-4">
                              {active.verification.shipment.events.map((ev, i) => (
                                <li key={i} className="relative">
                                  <span className="absolute -left-[21px] top-1.5 h-2 w-2 rounded-full bg-teal-500" aria-hidden />
                                  <p className="text-xs font-medium">
                                    {ev.status} <span className="font-normal text-muted-foreground">· {fmtDT(ev.occurredAt)}</span>
                                  </p>
                                  {ev.description ? (
                                    <p className="text-[11px] text-muted-foreground">{ev.description}</p>
                                  ) : null}
                                  <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                    <SourceChip source={ev.source} />
                                    {ev.location ? (
                                      <span className="rounded-full bg-muted/60 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                        {ev.location}
                                      </span>
                                    ) : null}
                                  </div>
                                </li>
                              ))}
                            </ol>
                          ) : (
                            <p className="text-xs text-muted-foreground">No shipment events recorded yet.</p>
                          )}
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">No shipment record — no courier booking on this order.</p>
                      )}
                    </>
                  ) : (
                    <EmptyState title="No order data" hint="The linked order could not be loaded for verification." />
                  )}
                </CardContent>
              </Card>

              {/* ---------------------------------------- buyer messages */}
              {active.messages.length > 0 ? (
                <div className="space-y-2">
                  <p className="flex items-center gap-1.5 text-xs font-semibold">
                    <MessageSquare className="h-3.5 w-3.5" /> Request messages
                  </p>
                  <div className="max-h-40 space-y-2 overflow-y-auto rounded-lg border bg-muted/20 p-3">
                    {active.messages.map((m, i) => (
                      <div key={i} className="text-xs">
                        <p className="font-medium">
                          {m.senderName} <span className="text-muted-foreground">({m.senderType}, {fmtDT(m.createdAt)})</span>
                        </p>
                        <p className="whitespace-pre-wrap text-muted-foreground">{m.body}</p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {/* -------------------------------------- resolution actions */}
              {adminResolvable ? (
                <div className="space-y-3">
                  {conflict ? (
                    <div
                      role="alert"
                      className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200"
                    >
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <div className="min-w-0">
                        <p className="font-bold">Collection confirmed since this panel was rendered</p>
                        <p className="mt-0.5">{conflict}</p>
                      </div>
                    </div>
                  ) : null}
                  <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-[11px] text-muted-foreground">
                      One confirmed action per resolution — the order, restock and refund are processed together.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        variant="outline"
                        className="min-h-[44px] sm:min-h-0"
                        disabled={busy}
                        onClick={() => { setRejectNote(""); setRejectOpen(true); }}
                      >
                        Reject
                      </Button>
                      <Button className="min-h-[44px] sm:min-h-0" disabled={busy} onClick={() => setConfirmOpen(true)}>
                        Cancel &amp; refund
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <p className="rounded-lg border bg-muted/20 p-3 text-[11px] text-muted-foreground">
                  This request is still with the seller. It becomes admin-resolvable here only once the order crosses its
                  cancellation-eligibility deadline unfulfilled (it then shows as “Seller review — now eligible”).
                </p>
              )}
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* ------------------------------------- cancel & refund confirmation */}
      <ConfirmDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        title={`Cancel & refund order ${active?.orderNumber ?? ""}?`}
        description="This cancels the order, restocks items and processes the refund through the approved refund chain."
        confirmLabel="Cancel & refund"
        loading={busy}
        onConfirm={() => void resolveCancelRefund()}
      >
        {active?.verification?.collectionConfirmed ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              The courier has CONFIRMED collection of this parcel — the missed-fulfilment protection no longer applies.
              Reject the request instead and ask the buyer to wait for delivery.
            </p>
          </div>
        ) : null}
      </ConfirmDialog>

      {/* --------------------------------------------- reject reason dialog */}
      <Dialog open={rejectOpen} onOpenChange={(o) => { setRejectOpen(o); if (!o) setRejectNote(""); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Reject cancellation — {active?.orderNumber}</DialogTitle>
            <DialogDescription>
              The buyer is informed of your reason and pointed at the return flow once the order is delivered.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label>Reason (required, min 4 characters)</Label>
            <Textarea
              value={rejectNote}
              onChange={(e) => setRejectNote(e.target.value)}
              rows={4}
              placeholder="e.g. Courier tracking confirms the parcel was collected before the deadline — the protection no longer applies."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" className="min-h-[44px] sm:min-h-0" disabled={busy} onClick={() => setRejectOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="min-h-[44px] sm:min-h-0"
              disabled={busy || rejectNote.trim().length < 4}
              onClick={() => void rejectCancellation()}
            >
              {busy ? "Rejecting…" : "Reject request"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
