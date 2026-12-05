"use client";

// ============================================================================
// SELLER AFTER-SALES PANELS (2026-12-05 refactor, Phase 4).
//  • SellerReturnsPanel — the seller's RETURNS & EXCHANGES queue: approve /
//    reject / request-info / resolve + conversation. Seller-managed model:
//    the seller owns first-line resolution; money moves only via refunds.
//  • SellerComplaintsPanel — buyer complaints routed to this store (seller
//    first-line responsibility; escalation hands over to platform mediation).
// ============================================================================

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { LifeBuoy, RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { formatMinor } from "@/lib/money";
import { apiGet, apiSend } from "./ui-bits";
import { EmptyState, fmtDateTime } from "./ui-bits";

type ReturnMessage = { senderType: string; senderName: string; body: string; createdAt: string };
type ReturnRow = {
  id: string; orderNumber: string; orderStatus: string | null; orderTotalMinor: number | null; buyerName: string | null;
  type: string; reason: string; status: string; resolutionNote: string | null;
  responseDueAt: string | null; responseOverdue: boolean; respondedAt: string | null; resolvedAt: string | null;
  escalatedAt: string | null; createdAt: string; messages: ReturnMessage[];
};

const STATUS_TONE: Record<string, string> = {
  requested: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  info_requested: "bg-amber-50 text-amber-800 dark:bg-amber-950/40 dark:text-amber-300",
  approved: "bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300",
  escalated: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
  resolved: "bg-teal-50 text-teal-800 dark:bg-teal-950/40 dark:text-teal-300",
};

export function SellerReturnsPanel() {
  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<ReturnRow | null>(null);
  const [action, setAction] = useState("approve");
  const [note, setNote] = useState("");
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    apiGet<{ returns: ReturnRow[] }>("/api/store/returns")
      .then((d) => setRows(d.returns))
      .catch(() => setRows([]))
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load]);

  const refreshActive = async () => {
    if (!active) return;
    try {
      const d = await apiGet<{ returns: ReturnRow[] }>("/api/store/returns");
      const mine = d.returns.find((r) => r.id === active.id) ?? null;
      setRows(d.returns);
      setActive(mine ? { ...mine, messages: mine.messages } : null);
    } catch {
      /* non-fatal */
    }
  };

  const respond = async () => {
    if (!active) return;
    setBusy(true);
    try {
      await apiSend("POST", `/api/store/returns/${active.id}/respond`, { action, note });
      toast.success("Response recorded");
      setNote("");
      setActive(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const sendReply = async () => {
    if (!active || reply.trim().length < 1) return;
    setBusy(true);
    try {
      await apiSend("POST", `/api/store/returns/${active.id}/message`, { body: reply.trim() });
      setReply("");
      await refreshActive();
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Message failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">Returns &amp; Exchanges</h2>
        <p className="text-sm text-muted-foreground">
          Your buyers&rsquo; return and exchange requests. You manage these directly — approve, ask for more info, or decline with a reason. Refunds are filed separately from the order&rsquo;s refund flow.
        </p>
      </div>
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base"><RotateCcw className="h-4 w-4" /> Request queue</CardTitle>
          <CardDescription>Buyers are notified of every response. Unanswered requests past the response window are flagged.</CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {loading ? (
            <p className="py-8 text-center text-sm text-muted-foreground">Loading…</p>
          ) : rows.length === 0 ? (
            <EmptyState title="No return requests" hint="When a buyer asks for a return or exchange, it lands here." />
          ) : (
            <div className="space-y-2">
              {rows.map((r) => (
                <div key={r.id} className="rounded-xl border p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        {r.orderNumber} · <span className="capitalize">{r.type}</span>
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
                        {r.status.replace(/_/g, " ")}
                      </Badge>
                      {!["resolved", "rejected", "cancelled", "escalated"].includes(r.status) ? (
                        <Button size="sm" variant="outline" onClick={() => { setActive(r); setAction(r.status === "approved" ? "resolve" : "approve"); setNote(""); }}>
                          Respond
                        </Button>
                      ) : (
                        <Button size="sm" variant="ghost" onClick={() => setActive(r)}>View</Button>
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
            <DialogTitle>{active ? `${active.orderNumber} — ${active.type} request` : ""}</DialogTitle>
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

              {active.status !== "escalated" && !["resolved", "rejected", "cancelled"].includes(active.status) ? (
                <>
                  <div className="space-y-1">
                    <Label>Action</Label>
                    <Select value={action} onValueChange={setAction}>
                      <SelectTrigger aria-label="Action"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {active.status === "approved" ? (
                          <SelectItem value="resolve">Mark resolved (exchange/return completed)</SelectItem>
                        ) : (
                          <>
                            <SelectItem value="approve">Approve</SelectItem>
                            <SelectItem value="request_info">Request more information</SelectItem>
                            <SelectItem value="reject">Reject (reason required)</SelectItem>
                          </>
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1">
                    <Label>Note to buyer {action === "reject" || action === "resolve" ? "(required)" : "(optional)"}</Label>
                    <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Approved — please courier the item back to…" />
                  </div>
                  <Button onClick={respond} disabled={busy || ((action === "reject" || action === "resolve") && note.trim().length < 4)}>
                    {busy ? "Saving…" : "Submit response"}
                  </Button>
                  <div className="border-t pt-3">
                    <Label>Quick message (no status change)</Label>
                    <div className="mt-1.5 flex gap-2">
                      <Textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Arrange pickup, ask a question…" className="min-h-[44px]" />
                      <Button variant="outline" onClick={sendReply} disabled={busy || reply.trim().length < 1}>Send</Button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="rounded-lg bg-muted/40 p-2.5 text-xs text-muted-foreground">
                  {active.status === "escalated"
                    ? "This request has been escalated to platform mediation — the NOMOFEE team will resolve it; the conversation stays visible to you."
                    : `This request is ${active.status}. ${active.resolutionNote ?? ""}`}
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
