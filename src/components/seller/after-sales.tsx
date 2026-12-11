"use client";

// ============================================================================
// SELLER AFTER-SALES PANELS (2026-12-05 refactor, Phase 4; 2026-12-12 policy
// rebuild of the returns queue).
//  • SellerReturnsPanel — the seller's RETURNS / EXCHANGES / CANCELLATIONS
//    queue: the FULL seller decision machine on POST
//    /api/store/returns/[id]/respond (approve / reject / request_info /
//    resolve / mark_received / inspect / dispatch_replacement /
//    mark_fee_settled / close) + conversation. Seller-managed model: the
//    seller owns first-line resolution; money moves only via refunds (the
//    cancel-approve chain is the sanctioned exception).
//  • SellerComplaintsPanel — buyer complaints routed to this store (seller
//    first-line responsibility; escalation hands over to platform mediation).
//  • SellerFraudReportsPanel — seller-requested fraud investigations
//    (GET/POST /api/store/fraud-reports) on top of the platform's baseline
//    payment-security monitoring (Phase 4-D).
// ============================================================================

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { ChevronDown, LifeBuoy, RotateCcw, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { formatMinor } from "@/lib/money";
import { cn } from "@/lib/utils";
import { apiGet, apiSend, MoneyInput } from "./ui-bits";
import { EmptyState, fmtDateTime } from "./ui-bits";

type ReturnMessage = { senderType: string; senderName: string; body: string; createdAt: string };

/** GET /api/store/returns row — 2026-12-12 policy build: extended with the
 *  strict inspection-gated policy fields (reason taxonomy, fee decision,
 *  exchange replacement timestamps, inspection outcome). Additive — the
 *  original fields keep their names and shapes. */
type ReturnRow = {
  id: string; orderNumber: string; orderStatus: string | null; orderTotalMinor: number | null; buyerName: string | null;
  type: string; effectiveType?: "refund" | "return" | "exchange"; reason: string; reasonCode: string | null; faultParty: string | null; status: string;
  feeBearer: string | null; returnFeeMinor: number | null; redeliveryFeeMinor: number | null;
  feeSettlement: string | null; feeSettledAt: string | null;
  replacementVariantId: string | null; replacementDispatchedAt: string | null;
  inspectedAt: string | null; inspectionNote: string | null;
  resolutionNote: string | null;
  responseDueAt: string | null; responseOverdue: boolean; respondedAt: string | null; resolvedAt: string | null;
  escalatedAt: string | null; createdAt: string; messages: ReturnMessage[];
};

/** POST /api/store/returns/[id]/respond result — only the fields the relevant
 *  action returns are populated (cancel-approve adds `refund`). */
type RespondResult = {
  id: string;
  status?: string | null;
  refund?: { id: string; status: string; degradedReason?: string | null } | null;
  feeSettledAt?: string | null;
  replacementDispatchedAt?: string | null;
};

// Request-type display labels — keyed on the LIFECYCLE-HONEST effective type
// (2026-12-11 UX correction): a request on an order that has not been
// delivered is a REFUND (nothing to ship back — money-back only, incl. cancel
// requests and legacy return rows filed pre-fulfilment); post-delivery keeps
// the honest return/exchange meaning.
const TYPE_LABELS: Record<string, string> = {
  refund: "Refund request",
  return: "Return request",
  exchange: "Exchange request",
  cancel: "Refund request",
};
const typeLabel = (t: string) => TYPE_LABELS[t] ?? t.replace(/_/g, " ");

/** Effective type with a client fallback when the API row predates the
 *  effectiveType field: pre-delivery order → "refund". */
const POST_DELIVERY = ["delivered", "received", "completed"];
function effectiveTypeOf(r: { type: string; effectiveType?: "refund" | "return" | "exchange"; orderStatus: string | null }): "refund" | "return" | "exchange" {
  if (r.effectiveType) return r.effectiveType;
  if (r.orderStatus && POST_DELIVERY.includes(r.orderStatus)) return r.type === "exchange" ? "exchange" : "return";
  return "refund";
}

// Clear labels for the 2026-12-12 machine states (every other status keeps
// the raw status text it had before).
const STATUS_LABELS: Record<string, string> = {
  awaiting_return: "Awaiting buyer's return",
  inspecting: "Inspecting returned item",
  admin_review: "With NOMOFEE after-sales",
};
const statusLabel = (s: string) => STATUS_LABELS[s] ?? s.replace(/_/g, " ");

const STATUS_TONE: Record<string, string> = {
  requested: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  info_requested: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  approved: "bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300",
  escalated: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
  resolved: "bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300",
  // 2026-12-12 policy build — the inspection-gated machine states
  awaiting_return: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  inspecting: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  admin_review: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
};

/** Fee cap hint for the approve form (returns.max_fee_minor default = RM 25;
 *  the API enforces the live setting and answers FEE_POLICY on breach). */
const FEE_CAP_HINT = "max RM 25";

export function SellerReturnsPanel() {
  const [rows, setRows] = useState<ReturnRow[]>([]);
  // 2026-12-11 UX correction — the queue groups by LIFECYCLE-HONEST type:
  // Refunds (pre-delivery requests — approve = instant refund) / Returns /
  // Exchanges. Defaults to Refunds: it is the queue that needs the fastest
  // decision and the one the dashboard "Refund requests" counter points at.
  const [filter, setFilter] = useState<"refund" | "return" | "exchange">("refund");
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<ReturnRow | null>(null);
  const [action, setAction] = useState("approve");
  const [note, setNote] = useState("");
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);
  // Approve-form state (§5.6 fee decision + the return gate).
  const [requireReturn, setRequireReturn] = useState(true);
  const [feeOpen, setFeeOpen] = useState(false);
  const [feeBearer, setFeeBearer] = useState<"seller" | "buyer">("seller");
  const [returnFee, setReturnFee] = useState<number | null>(null);
  const [redeliveryFee, setRedeliveryFee] = useState<number | null>(null);
  // Inspection state (§5.5) — restock defaults to true (mirrors Refund.restock).
  const [restock, setRestock] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    apiGet<{ returns: ReturnRow[] }>("/api/store/returns")
      .then((d) => setRows(d.returns))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  /** Reset the decision form to the opened row's defaults. The fee bearer
   *  defaults to the request's fault party (buyer-fault → buyer, seller-fault
   *  → seller); one-directional generosity is mirrored by disabling the buyer
   *  option on seller-fault rows (the API would reject it with FEE_POLICY). */
  const resetDecisionForm = (r: ReturnRow) => {
    setAction("approve");
    setNote("");
    setRequireReturn(true);
    setFeeOpen(false);
    setFeeBearer(r.faultParty === "buyer" ? "buyer" : "seller");
    setReturnFee(null);
    setRedeliveryFee(null);
    setRestock(true);
  };

  const openRequest = (r: ReturnRow) => {
    setActive(r);
    setReply("");
    resetDecisionForm(r);
  };

  /** Re-fetch the queue and swap in the fresh row for the open dialog.
   *  Returns the fresh row (null when it vanished or the fetch failed). */
  const refreshActive = async (): Promise<ReturnRow | null> => {
    if (!active) return null;
    try {
      const d = await apiGet<{ returns: ReturnRow[] }>("/api/store/returns");
      const mine = d.returns.find((r) => r.id === active.id) ?? null;
      setRows(d.returns);
      setActive(mine);
      if (mine) resetDecisionForm(mine);
      return mine;
    } catch {
      return null;
    }
  };

  /** Contextual success toasts. The cancel-approve outcome is the one the
   *  policy pins: processed vs filed for admin processing. */
  const successMessageFor = (r: ReturnRow, act: string, res: RespondResult): string => {
    const eff = effectiveTypeOf(r);
    if (act === "approve" && eff === "refund") {
      return res.refund?.status === "processed"
        ? "Refund approved — processed, the buyer has their money back"
        : "Refund approved — filed for admin processing";
    }
    if (act === "approve" && eff === "return") {
      return requireReturn
        ? "Approved — waiting for the buyer to ship the item back"
        : "Approved — file the refund from the order to complete it";
    }
    if (act === "approve" && eff === "exchange") {
      return requireReturn && r.reasonCode !== "missing_item"
        ? "Exchange approved — waiting for the buyer to ship the item back"
        : "Exchange approved";
    }
    if (act === "reject") return "Request rejected";
    if (act === "request_info") return "Information requested";
    return "Response recorded";
  };

  /** One POST /respond + refresh + terminal close. 409s (STATE_INVALID,
   *  FEE_NOT_SETTLED, OUT_OF_STOCK, PARCEL_IN_TRANSIT, FEE_POLICY …) surface
   *  the API message verbatim in the error toast. */
  const runAction = async (body: Record<string, unknown>, successFor: (res: RespondResult) => string) => {
    if (!active || busy) return;
    setBusy(true);
    try {
      const res = await apiSend<RespondResult>("POST", `/api/store/returns/${active.id}/respond`, body);
      toast.success(successFor(res));
      const fresh = await refreshActive();
      if (fresh && ["resolved", "rejected", "cancelled"].includes(fresh.status)) setActive(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  /** Select-form submit (requested / info_requested). Fee bodies only ride
   *  non-cancel approvals; cancellations go out bare {action, note}. */
  const submitDecision = () => {
    const r = active;
    if (!r) return;
    const body: Record<string, unknown> = { action, note: note.trim() || undefined };
    // Fee bodies only ride POST-DELIVERY approvals (return/exchange). An
    // effective-refund request (pre-delivery, incl. cancel-type and legacy
    // rows) goes out bare — the server runs the instant cancel-refund chain.
    if (action === "approve" && effectiveTypeOf(r) !== "refund") {
      body.requireReturn = requireReturn;
      body.feeBearer = feeBearer;
      body.returnFeeMinor = returnFee ?? 0;
      if (r.type === "exchange") body.redeliveryFeeMinor = redeliveryFee ?? 0;
    }
    runAction(body, (res) => successMessageFor(r, action, res));
  };

  const sendReply = async () => {
    if (!active || reply.trim().length < 1) return;
    setBusy(true);
    try {
      await apiSend("POST", `/api/store/returns/${active.id}/message`, { body: reply.trim() });
      setReply("");
      await refreshActive();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Message failed");
    } finally {
      setBusy(false);
    }
  };

  // ---- dialog body fragments (built from the open row's status) ----------
  const noteTrimmed = note.trim();
  const sellerFault = active ? active.faultParty !== "buyer" : true; // null legacy → seller-fault rules
  // Effective-refund rows (pre-delivery, incl. cancel-type and legacy return
  // rows) behave like cancellations in the dialog: no return-shipment gate,
  // no fee decision — approve means "refund now" via the cancel-refund chain.
  const isRefundRequest = !!active && effectiveTypeOf(active) === "refund";
  const cancelShipped = !!active && isRefundRequest && active.orderStatus === "shipped";
  const redeliveryOnly = !!active && active.type === "exchange" && active.reasonCode === "missing_item";
  // Mirrors the API's dispatch guard (409 FEE_NOT_SETTLED on buyer-borne fees).
  const feeBlocked = !!active && active.feeBearer === "buyer" && !active.feeSettledAt && !active.replacementDispatchedAt;

  const quickMessage = (
    <div className="border-t pt-3">
      <Label>Quick message (no status change)</Label>
      <div className="mt-1.5 flex gap-2">
        <Textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Arrange pickup, ask a question…" className="min-h-[44px]" />
        <Button variant="outline" onClick={sendReply} disabled={busy || reply.trim().length < 1}>Send</Button>
      </div>
    </div>
  );

  const decisionBody = active ? (
    <>
      {/* ---- requested / info_requested: the first-line decision ---- */}
      {active.status === "requested" || active.status === "info_requested" ? (
        <>
          {cancelShipped ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
              The parcel may already be with the courier — approve is unavailable on shipped orders
            </p>
          ) : isRefundRequest ? (
            <p className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300">
              This order has not been shipped — approving refunds the buyer in full automatically (no return shipment needed).
            </p>
          ) : null}
          <div className="space-y-1">
            <Label>Action</Label>
            <Select value={action} onValueChange={setAction}>
              <SelectTrigger aria-label="Action"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="approve" disabled={cancelShipped}>Approve</SelectItem>
                <SelectItem value="request_info">Request more information</SelectItem>
                <SelectItem value="reject">Reject (reason required)</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {action === "approve" && !isRefundRequest ? (
            <div className="space-y-3 rounded-xl border p-3">
              {redeliveryOnly ? (
                <p className="rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  Redelivery-only — nothing to send back
                </p>
              ) : (
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">Require the buyer to ship the item back</p>
                    <p className="text-xs text-muted-foreground">Unchecked = approve on the photo evidence alone (no return shipment).</p>
                  </div>
                  <Checkbox
                    checked={requireReturn}
                    onCheckedChange={(v) => setRequireReturn(v === true)}
                    aria-label="Require the buyer to ship the item back"
                    className="mt-0.5"
                  />
                </div>
              )}
              <Collapsible open={feeOpen} onOpenChange={setFeeOpen}>
                <CollapsibleTrigger className="flex w-full items-center justify-between rounded-lg bg-muted/40 px-3 py-2 text-left text-xs font-medium hover:bg-muted/60">
                  {active.type === "exchange" ? "Return & redelivery fees" : "Return shipping fee"}
                  <ChevronDown className={cn("h-4 w-4 shrink-0 text-muted-foreground transition-transform", feeOpen && "rotate-180")} aria-hidden />
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-3 pt-2">
                  <div className="space-y-1">
                    <Label>Fee bearer</Label>
                    <Select value={feeBearer} onValueChange={(v) => setFeeBearer(v === "buyer" ? "buyer" : "seller")}>
                      <SelectTrigger className="min-h-[44px]" aria-label="Fee bearer"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="seller">You (the seller)</SelectItem>
                        <SelectItem value="buyer" disabled={sellerFault}>The buyer</SelectItem>
                      </SelectContent>
                    </Select>
                    {sellerFault ? (
                      <p className="text-[11px] text-muted-foreground">Seller-fault reasons cannot push the cost to the buyer</p>
                    ) : null}
                  </div>
                  <div className="space-y-1">
                    <Label>{active.type === "exchange" ? "Return leg (RM)" : "Fee amount (RM)"}</Label>
                    <MoneyInput valueMinor={returnFee} onChangeMinor={setReturnFee} />
                    <p className="text-[11px] text-muted-foreground">Optional — {FEE_CAP_HINT}</p>
                  </div>
                  {active.type === "exchange" ? (
                    <div className="space-y-1">
                      <Label>Redelivery leg (RM)</Label>
                      <MoneyInput valueMinor={redeliveryFee} onChangeMinor={setRedeliveryFee} />
                      <p className="text-[11px] text-muted-foreground">Optional — {FEE_CAP_HINT}</p>
                    </div>
                  ) : null}
                </CollapsibleContent>
              </Collapsible>
            </div>
          ) : null}
          <div className="space-y-1">
            <Label>Note to buyer {action === "reject" ? "(required)" : "(optional)"}</Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Approved — please courier the item back to…" />
          </div>
          <Button onClick={submitDecision} disabled={busy || (action === "reject" && noteTrimmed.length < 4)}>
            {busy ? "Saving…" : "Submit response"}
          </Button>
        </>
      ) : null}

      {/* ---- awaiting_return: the buyer owes the shipment ---- */}
      {active.status === "awaiting_return" ? (
        <>
          <p className="text-xs text-muted-foreground">
            The buyer is shipping the item back. Mark it received when it arrives, or close the request if they never send it.
          </p>
          <div className="space-y-1">
            <Label>
              Note to buyer <span className="font-normal text-muted-foreground">(optional for “Mark received” — required to close)</span>
            </Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Parcel received — inspecting tomorrow…" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() => runAction({ action: "mark_received", note: noteTrimmed || undefined }, () => "Return marked received — inspect the item next")}
            >
              Mark received
            </Button>
            <Button
              variant="outline"
              className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
              disabled={busy || noteTrimmed.length < 4}
              title="Requires a short explanation (min 4 characters)"
              onClick={() => runAction({ action: "close", note: noteTrimmed }, () => "Request closed — the buyer never shipped the return")}
            >
              Close (buyer never shipped)
            </Button>
          </div>
        </>
      ) : null}

      {/* ---- inspecting: the §5.5 inspection gate ---- */}
      {active.status === "inspecting" ? (
        <>
          <p className="text-xs text-muted-foreground">
            Inspect the returned item against the buyer's claim, then record the outcome. A failure requires a short note.
          </p>
          <div className="space-y-1">
            <Label>
              Inspection note <span className="font-normal text-muted-foreground">(required when failing)</span>
            </Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Item matches the claim — resalable" />
          </div>
          <div className="flex items-start justify-between gap-3 rounded-xl border p-3">
            <div className="min-w-0">
              <p className="text-sm font-medium">Restock the returned item</p>
              <p className="text-xs text-muted-foreground">Returns the units to inventory when the inspection passes.</p>
            </div>
            <Checkbox checked={restock} onCheckedChange={(v) => setRestock(v === true)} aria-label="Restock the returned item" className="mt-0.5" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() =>
                runAction({ action: "inspect", pass: true, restock, note: noteTrimmed || undefined }, () => "Inspection passed — file the refund from the order to complete it")
              }
            >
              Inspection PASS
            </Button>
            <Button
              variant="outline"
              className="text-rose-600 hover:bg-rose-50 hover:text-rose-700"
              disabled={busy || noteTrimmed.length < 4}
              title="An inspection-failure note is required (min 4 characters)"
              onClick={() => runAction({ action: "inspect", pass: false, note: noteTrimmed }, () => "Inspection failed — request rejected")}
            >
              Inspection FAIL
            </Button>
          </div>
        </>
      ) : null}

      {/* ---- approved + return: the file-refund reminder + resolve ---- */}
      {active.status === "approved" && active.type === "return" ? (
        <>
          <p className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300">
            {active.inspectedAt
              ? "Inspection passed — file the refund from the order to complete it (Admin → Refunds processes it)."
              : "Approved — file the refund from the order to complete it (Admin → Refunds processes it)."}
          </p>
          <div className="space-y-1">
            <Label>Note to buyer (required)</Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Refund filed and confirmed — closing this request" />
          </div>
          <Button disabled={busy || noteTrimmed.length < 4} onClick={() => runAction({ action: "resolve", note: noteTrimmed }, () => "Return resolved")}>
            Mark resolved
          </Button>
        </>
      ) : null}

      {/* ---- approved + exchange: fee settlement → dispatch → complete ---- */}
      {active.status === "approved" && active.type === "exchange" ? (
        <>
          <div className="rounded-xl border bg-muted/30 p-3 text-xs">
            <p><span className="font-medium">Fee bearer:</span> {active.feeBearer === "buyer" ? "The buyer" : "You (the seller)"}</p>
            {active.returnFeeMinor != null ? <p><span className="font-medium">Return fee:</span> {formatMinor(active.returnFeeMinor)}</p> : null}
            {active.redeliveryFeeMinor != null ? <p><span className="font-medium">Redelivery fee:</span> {formatMinor(active.redeliveryFeeMinor)}</p> : null}
          </div>
          <div className="space-y-1">
            <Label>
              Note to buyer <span className="font-normal text-muted-foreground">(optional; required to complete the exchange)</span>
            </Label>
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Replacement dispatched — tracking 123…" />
          </div>
          {active.feeBearer === "buyer" && !active.feeSettledAt ? (
            <>
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">
                Mark the buyer's replacement-shipping fee as received before dispatching
              </p>
              <Button
                disabled={busy}
                onClick={() => runAction({ action: "mark_fee_settled", note: noteTrimmed || undefined }, () => "Replacement-shipping fee marked as received")}
              >
                Fee received
              </Button>
            </>
          ) : null}
          {active.feeBearer === "buyer" && active.feeSettledAt ? (
            <p className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300">
              Replacement-shipping fee received {fmtDateTime(active.feeSettledAt)}
            </p>
          ) : null}
          {!active.replacementDispatchedAt ? (
            <>
              <Button
                disabled={busy || feeBlocked}
                onClick={() =>
                  runAction({ action: "dispatch_replacement", note: noteTrimmed || undefined }, () => "Replacement dispatched — stock updated, buyer notified")
                }
              >
                Dispatch replacement
              </Button>
              {feeBlocked ? (
                <p className="text-[11px] text-muted-foreground">Enabled once the replacement-shipping fee is marked as received.</p>
              ) : null}
            </>
          ) : (
            <>
              <p className="rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-800 dark:border-teal-900 dark:bg-teal-950/40 dark:text-teal-300">
                Replacement dispatched {fmtDateTime(active.replacementDispatchedAt)} — complete the exchange once the buyer receives it.
              </p>
              <Button disabled={busy || noteTrimmed.length < 4} onClick={() => runAction({ action: "resolve", note: noteTrimmed }, () => "Exchange completed")}>
                Complete exchange
              </Button>
            </>
          )}
        </>
      ) : null}
    </>
  ) : null;

  // ---- queue grouping (2026-12-11 UX correction) — counts per effective
  // type drive the sub-tabs; the filtered list renders below.
  const openish = (r: ReturnRow) => !["resolved", "rejected", "cancelled"].includes(r.status);
  const counts = {
    refund: rows.filter((r) => effectiveTypeOf(r) === "refund").length,
    return: rows.filter((r) => effectiveTypeOf(r) === "return").length,
    exchange: rows.filter((r) => effectiveTypeOf(r) === "exchange").length,
  };
  const openCount = rows.filter(openish).length;
  const filtered = rows.filter((r) => effectiveTypeOf(r) === filter);
  const FILTER_TABS: { key: "refund" | "return" | "exchange"; label: string; hint: string }[] = [
    { key: "refund", label: "Refunds", hint: "Orders not yet shipped — approving refunds the buyer automatically" },
    { key: "return", label: "Returns", hint: "Delivered orders — the buyer ships the item back, you inspect, then refund" },
    { key: "exchange", label: "Exchanges", hint: "Delivered orders — the buyer ships it back and you dispatch a replacement" },
  ];
  const activeFilterHint = FILTER_TABS.find((t) => t.key === filter)?.hint ?? "";

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Refunds, Returns &amp; Exchanges</h2>
        <p className="text-sm text-muted-foreground">
          Your buyers&rsquo; refund, return and exchange requests. You manage these directly — approve, ask for more info, or decline with a reason.
          {openCount > 0 ? ` ${openCount} awaiting your response.` : " All caught up."}
        </p>
      </div>
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <CardTitle className="flex items-center gap-2 text-base"><RotateCcw className="h-4 w-4" /> Request queue</CardTitle>
              <CardDescription>Buyers are notified of every response. Unanswered requests past the response window are flagged.</CardDescription>
            </div>
            <div role="tablist" aria-label="Request type filter" className="flex w-full gap-1 rounded-full bg-muted/60 p-1 sm:w-auto">
              {FILTER_TABS.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={filter === t.key}
                  onClick={() => setFilter(t.key)}
                  className={
                    "flex min-h-[36px] flex-1 items-center justify-center gap-1.5 rounded-full px-3.5 text-xs font-semibold transition-colors sm:flex-none " +
                    (filter === t.key
                      ? "bg-card text-foreground shadow-soft"
                      : "text-muted-foreground hover:text-foreground")
                  }
                >
                  {t.label}
                  <span
                    className={
                      "rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums " +
                      (filter === t.key ? "bg-teal-50 text-teal-700" : "bg-muted text-muted-foreground")
                    }
                  >
                    {counts[t.key]}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <p className="pt-1 text-xs text-muted-foreground">{activeFilterHint}</p>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>
          ) : rows.length === 0 ? (
            <EmptyState title="No requests yet" hint="When a buyer asks for a refund, return or exchange, it lands here." />
          ) : filtered.length === 0 ? (
            <EmptyState title={`No ${filter === "refund" ? "refund" : filter} requests`} hint="Switch tabs to see the other queues." />
          ) : (
            <div className="space-y-2">
              {filtered.map((r) => (
                <div key={r.id} className="rounded-xl border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {r.orderNumber} · {typeLabel(effectiveTypeOf(r))}
                        {r.orderTotalMinor != null ? <span className="text-muted-foreground"> · {formatMinor(r.orderTotalMinor)}</span> : null}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={r.reason}>{r.reason}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {fmtDateTime(r.createdAt)}
                        {r.responseOverdue ? " · response overdue" : r.responseDueAt && !r.respondedAt ? ` · respond by ${fmtDateTime(r.responseDueAt)}` : ""}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge className={STATUS_TONE[r.status] ?? ""} variant={["cancelled", "rejected"].includes(r.status) ? "outline" : "default"}>
                        {statusLabel(r.status)}
                      </Badge>
                      {!["resolved", "rejected", "cancelled", "escalated", "admin_review"].includes(r.status) ? (
                        <Button size="sm" variant="outline" onClick={() => openRequest(r)}>
                          Respond
                        </Button>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => openRequest(r)}>View</Button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{active ? `${active.orderNumber} — ${typeLabel(effectiveTypeOf(active))}` : ""}</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border bg-muted/20 p-3">
                {active.messages.map((m, i) => (
                  <div key={i} className="text-xs">
                    <p className="font-medium">
                      {m.senderName} <span className="text-muted-foreground">({m.senderType}, {fmtDateTime(m.createdAt)})</span></p>
                    <p className="text-muted-foreground">{m.body}</p>
                  </div>
                ))}
              </div>

              {["resolved", "rejected", "cancelled"].includes(active.status) ? (
                <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                  This request is {active.status}. {active.resolutionNote ?? ""}
                </p>
              ) : active.status === "escalated" ? (
                <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                  This request has been escalated to platform mediation — the NOMOFEE team will resolve it; the conversation stays visible to you.
                </p>
              ) : active.status === "admin_review" ? (
                <>
                  {/* admin_review — platform-owned: NO seller decision buttons
                      (the respond route answers 409 ADMIN_REVIEW anyway). The
                      conversation stays open for coordination with the buyer. */}
                  <p className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs text-red-700 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
                    With NOMOFEE after-sales — only an admin can resolve this
                  </p>
                  {quickMessage}
                </>
              ) : (
                <>
                  {decisionBody}
                  {quickMessage}
                </>
              )}
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setActive(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------------- complaints */

type ComplaintRow = {
  id: string; subject: string; status: string; priority: string; contextType: string | null;
  buyerEmail: string | null; escalated: boolean; escalatedAt: string | null;
  createdAt: string; updatedAt: string;
  messages: { authorType: string; authorLabel: string; body: string; createdAt: string }[];
};

export function SellerComplaintsPanel() {
  const [rows, setRows] = useState<ComplaintRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<ComplaintRow | null>(null);
  const [reply, setReply] = useState("");
  const [resolveNote, setResolveNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    apiGet<{ complaints: ComplaintRow[] }>("/api/store/complaints")
      .then((d) => setRows(d.complaints))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  const refreshActive = async () => {
    if (!active) return;
    try {
      const d = await apiGet<{ complaints: ComplaintRow[] }>("/api/store/complaints");
      setRows(d.complaints);
      setActive(d.complaints.find((c) => c.id === active.id) ?? null);
    } catch {
      /* non-fatal */
    }
  };

  const sendReply = async () => {
    if (!active || reply.trim().length < 1) return;
    setBusy(true);
    try {
      await apiSend("POST", `/api/store/complaints/${active.id}/reply`, { body: reply.trim() });
      setReply("");
      await refreshActive();
      toast.success("Reply sent to buyer");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Reply failed");
    } finally {
      setBusy(false);
    }
  };

  const resolve = async () => {
    if (!active || resolveNote.trim().length < 4) return;
    setBusy(true);
    try {
      await apiSend("POST", `/api/store/complaints/${active.id}/resolve`, { note: resolveNote.trim() });
      setResolveNote("");
      setActive(null);
      load();
      toast.success("Complaint resolved");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Resolve failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Buyer Complaints</h2>
        <p className="text-sm text-muted-foreground">
          Buyer complaints about your store are routed here first — you have first-line responsibility to respond and resolve. Unresolved complaints can be escalated by the buyer to platform mediation.
        </p>
      </div>
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base"><LifeBuoy className="h-4 w-4" /> Complaint inbox</CardTitle>
          <CardDescription>Respond promptly — responsive sellers keep their buyers out of platform mediation.</CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>
          ) : rows.length === 0 ? (
            <EmptyState title="No complaints" hint="Buyer complaints about your store appear here." />
          ) : (
            <div className="space-y-2">
              {rows.map((c) => (
                <div key={c.id} className="rounded-xl border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-medium">{c.subject}</p>
                      <p className="text-xs text-muted-foreground">
                        {c.buyerEmail ?? "buyer"} · {c.messages.length} messages · {fmtDateTime(c.updatedAt)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      {c.escalated ? <Badge className="bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300">escalated</Badge> : null}
                      <Badge variant="outline">{c.status}</Badge>
                      <Button size="sm" variant="outline" onClick={() => setActive(c)}>Open</Button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{active?.subject}</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border bg-muted/20 p-3">
                {active.messages.map((m, i) => (
                  <div key={i} className="text-xs">
                    <p className="font-medium">
                      {m.authorLabel} <span className="text-muted-foreground">({m.authorType}, {fmtDateTime(m.createdAt)})</span></p>
                    <p className="text-muted-foreground">{m.body}</p>
                  </div>
                ))}
              </div>
              {!active.escalated && active.status !== "closed" ? (
                <>
                  <div className="flex gap-2">
                    <Textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Reply to the buyer…" className="min-h-[44px]" />
                    <Button variant="outline" onClick={sendReply} disabled={busy || reply.trim().length < 1}>Send</Button>
                  </div>
                  <div className="space-y-1 border-t pt-3">
                    <Label>Mark resolved</Label>
                    <div className="flex gap-2">
                      <Textarea value={resolveNote} onChange={(e) => setResolveNote(e.target.value)} placeholder="How was the complaint resolved?" className="min-h-[44px]" />
                      <Button onClick={resolve} disabled={busy || resolveNote.trim().length < 4}>Resolve</Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                  {active.escalated
                    ? "This complaint has been escalated to platform mediation — the admin team has taken over; your replies remain visible to them."
                    : "This complaint is closed."}
                </p>
              )}
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setActive(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* --------------------------------------------------------- fraud reports */

// GET /api/store/fraud-reports row (server validates + fills order context).
type FraudReportRow = {
  id: string; orderNumber: string | null; category: string; description: string;
  status: string; findings: string | null; assignedEmail: string | null;
  resolvedAt: string | null; createdAt: string;
};

const FRAUD_CATEGORIES = [
  { value: "suspicious_order", label: "Suspicious order" },
  { value: "payment_fraud", label: "Payment fraud" },
  { value: "platform_abuse", label: "Platform abuse" },
  { value: "buyer_behaviour", label: "Buyer behaviour" },
  { value: "other", label: "Other" },
];

const fraudCategoryLabel = (v: string) => FRAUD_CATEGORIES.find((c) => c.value === v)?.label ?? v.replace(/_/g, " ");

// Same tone vocabulary as the returns STATUS_TONE above (amber = with us,
// teal = good outcome, slate = closed-no-action).
const FRAUD_STATUS_TONE: Record<string, string> = {
  submitted: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  investigating: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  resolved: "bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300",
  dismissed: "bg-slate-100 text-slate-600 dark:bg-zinc-900 dark:text-zinc-400",
};

export function SellerFraudReportsPanel() {
  const [rows, setRows] = useState<FraudReportRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [category, setCategory] = useState("suspicious_order");
  const [orderNumber, setOrderNumber] = useState("");
  const [description, setDescription] = useState("");
  const [evidence, setEvidence] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    apiGet<{ reports: FraudReportRow[] }>("/api/store/fraud-reports")
      .then((d) => setRows(d.reports))
      .catch((e) => {
        setRows([]);
        setError(e instanceof Error ? e.message : "Could not load your fraud reports");
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  const submit = async () => {
    if (description.trim().length < 10) return;
    setBusy(true);
    try {
      // one evidence note per non-empty line (≤ 20 — same cap as the API)
      const evidenceLines = evidence
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 20);
      await apiSend("POST", "/api/store/fraud-reports", {
        category,
        description: description.trim(),
        orderNumber: orderNumber.trim() || undefined,
        evidence: evidenceLines.length ? evidenceLines : undefined,
      });
      toast.success("Investigation requested", { description: "The NOMOFEE trust & safety team will review your report." });
      setFormOpen(false);
      setCategory("suspicious_order");
      setOrderNumber("");
      setDescription("");
      setEvidence("");
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not submit request");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold">Fraud Reports</h2>
          <p className="text-sm text-muted-foreground">
            Request a NOMOFEE investigation into suspicious orders, payments or buyer behaviour. Reports are handled by the platform&rsquo;s trust &amp; safety team on top of the baseline payment-security monitoring.
          </p>
        </div>
        <Button className="min-h-[44px] gap-1.5" onClick={() => setFormOpen(true)}>
          <ShieldAlert className="h-4 w-4" /> Request investigation
        </Button>
      </div>
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base"><ShieldAlert className="h-4 w-4" /> Your cases</CardTitle>
          <CardDescription>Submitted, investigating, resolved and dismissed reports — with the team&rsquo;s findings when a case closes.</CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {error ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center">
              <p className="text-sm font-medium">{error}</p>
              <Button size="sm" variant="outline" className="min-h-[44px]" onClick={load}>Retry</Button>
            </div>
          ) : loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>
          ) : rows.length === 0 ? (
            <EmptyState title="No fraud reports" hint="Request an investigation whenever something about an order or buyer feels off." />
          ) : (
            <div className="space-y-2">
              {rows.map((r) => (
                <div key={r.id} className="rounded-xl border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {fraudCategoryLabel(r.category)}
                        {r.orderNumber ? <span className="font-mono text-muted-foreground"> · {r.orderNumber}</span> : null}
                      </p>
                      <p className="truncate text-xs text-muted-foreground" title={r.description}>{r.description}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {fmtDateTime(r.createdAt)}
                        {r.assignedEmail ? ` · handled by ${r.assignedEmail}` : ""}
                        {r.resolvedAt ? ` · closed ${fmtDateTime(r.resolvedAt)}` : ""}
                      </p>
                      {r.findings ? (
                        <p className="mt-1 line-clamp-2 text-xs" title={r.findings}>
                          <span className="font-medium">Findings:</span> {r.findings}
                        </p>
                      ) : null}
                    </div>
                    <Badge
                      className={FRAUD_STATUS_TONE[r.status] ?? ""}
                      variant={r.status === "dismissed" ? "outline" : "default"}
                    >
                      {r.status}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={formOpen} onOpenChange={(o) => !o && setFormOpen(false)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Request a fraud investigation</DialogTitle>
            <DialogDescription>
              Describe what you observed — the trust &amp; safety team reviews every request and reports findings back here.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Category</Label>
              <Select value={category} onValueChange={setCategory}>
                <SelectTrigger className="min-h-[44px]" aria-label="Report category"><SelectValue /></SelectTrigger>
                <SelectContent>
                  {FRAUD_CATEGORIES.map((c) => (
                    <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="fraud-order-number">Order number (optional)</Label>
              <Input
                id="fraud-order-number"
                value={orderNumber}
                onChange={(e) => setOrderNumber(e.target.value)}
                placeholder="An order from YOUR store, e.g. NM-2X4Y6"
                autoComplete="off"
              />
              <p className="text-[11px] text-muted-foreground">Only needed when the case relates to a specific order.</p>
            </div>
            <div className="space-y-1">
              <Label htmlFor="fraud-description">What happened? (required)</Label>
              <Textarea
                id="fraud-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={4}
                placeholder="Describe the suspicious activity — behaviours, amounts, patterns… (10–4000 characters)"
                className="resize-none"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="fraud-evidence">Evidence notes (optional — one per line, max 20)</Label>
              <Textarea
                id="fraud-evidence"
                value={evidence}
                onChange={(e) => setEvidence(e.target.value)}
                rows={3}
                placeholder={"e.g. Buyer asked to redirect to a different address after payment\nCard name does not match the shipping name"}
                className="resize-none"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setFormOpen(false)} className="min-h-[44px] sm:min-h-0">Cancel</Button>
            <Button onClick={submit} disabled={busy || description.trim().length < 10} className="min-h-[44px] sm:min-h-0">
              {busy ? "Submitting…" : "Submit request"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
