"use client";

// ============================================================================
// BUYER AFTER-SALES PANELS (2026-12-05 refactor, Phase 4).
//  • BuyerReturnsPanel — "My Returns": submit return/exchange requests (routed
//    to the seller), follow the conversation, cancel, escalate to platform
//    mediation when unresolved.
//  • BuyerComplaintsPanel — file complaints against a store/order (routed to
//    the seller first), reply, escalate.
// Both panels live in the Me hub as the buyer's after-sales home.
// ============================================================================

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { LifeBuoy, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ArrowLeft } from "lucide-react";
import { fetchEnvelope, postJson } from "./ui-bits";

/** Local SubHeader (same pattern as me-hub's — sticky frosted back bar). */
function SubHeader({ title, onBack, action }: { title: string; onBack: () => void; action?: React.ReactNode }) {
  return (
    <div className="sticky top-[72px] z-20 -mx-3 -mt-4 mb-4 flex items-center gap-2.5 border-b border-slate-200/70 bg-white/80 px-3 py-3 backdrop-blur-md sm:-mx-4 sm:-mt-6 sm:px-4 md:top-[68px]">
      <button
        type="button"
        onClick={onBack}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm transition-colors hover:border-teal-400 hover:text-teal-700"
        aria-label="Back to dashboard"
      >
        <ArrowLeft className="h-4 w-4" />
      </button>
      <h1 className="flex-1 truncate text-base font-bold tracking-tight text-slate-900 sm:text-lg">{title}</h1>
      {action}
    </div>
  );
}

type ReturnMessage = { senderType: string; senderName: string; body: string; createdAt: string };
type ReturnRow = {
  id: string; orderNumber: string; storeName: string | null; type: string; reason: string; status: string;
  resolutionNote: string | null; responseDueAt: string | null; respondedAt: string | null; resolvedAt: string | null;
  escalatedAt: string | null; createdAt: string; messages: ReturnMessage[];
};
type OrderOption = { id: string; orderNumber: string; store: { name: string }; status: string; totalMinor: number };

const fmtDT = (v: string | null) => (v ? new Date(v).toLocaleString("en-MY", { dateStyle: "medium", timeStyle: "short" }) : "—");

const STATUS_TONE: Record<string, string> = {
  requested: "bg-amber-50 text-amber-800",
  info_requested: "bg-amber-50 text-amber-800",
  approved: "bg-teal-50 text-teal-800",
  escalated: "bg-rose-50 text-rose-700",
  resolved: "bg-teal-50 text-teal-800",
};

export function BuyerReturnsPanel({ onBack }: { onBack: () => void }) {
  const [rows, setRows] = useState<ReturnRow[] | null>(null);
  const [orders, setOrders] = useState<OrderOption[]>([]);
  const [open, setOpen] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [type, setType] = useState<"return" | "exchange">("return");
  const [reason, setReason] = useState("");
  const [active, setActive] = useState<ReturnRow | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void fetchEnvelope<{ returns: ReturnRow[] }>("/api/me/returns")
      .then((d) => setRows(d.data.returns))
      .catch(() => setRows([]));
  }, []);
  useEffect(load, [load]);

  useEffect(() => {
    // Eligible orders for the request form (buyer's own recent orders).
    void fetchEnvelope<{ orders: OrderOption[] }>("/api/me/orders?page=1&size=25")
      .then((d) =>
        setOrders(
          d.data.orders.filter((o) => ["paid", "processing", "shipped", "delivered", "received", "completed"].includes(o.status))
        )
      )
      .catch(() => setOrders([]));
  }, []);

  const submit = async () => {
    if (!orderNumber || reason.trim().length < 10) return;
    setBusy(true);
    try {
      await postJson(`/api/me/orders/${orderNumber}/return-request`, { type, reason: reason.trim() });
      toast.success("Request sent to the seller", { description: "You'll be notified when they respond." });
      setOpen(false);
      setOrderNumber("");
      setReason("");
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not submit request");
    } finally {
      setBusy(false);
    }
  };

  const refreshActive = async () => {
    if (!active) return;
    try {
      const d = await fetchEnvelope<{ returns: ReturnRow[] }>("/api/me/returns");
      setRows(d.data.returns);
      setActive(d.data.returns.find((r) => r.id === active.id) ?? null);
    } catch {
      /* non-fatal */
    }
  };

  const sendReply = async () => {
    if (!active || reply.trim().length < 1) return;
    setBusy(true);
    try {
      await postJson(`/api/me/returns/${active.id}/message`, { body: reply.trim() });
      setReply("");
      await refreshActive();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Message failed");
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (id: string) => {
    setBusy(true);
    try {
      await postJson(`/api/me/returns/${id}/cancel`, {});
      toast.success("Request cancelled");
      setActive(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Cancel failed");
    } finally {
      setBusy(false);
    }
  };

  const escalate = async (id: string) => {
    setBusy(true);
    try {
      await postJson(`/api/me/returns/${id}/escalate`, {});
      toast.success("Escalated to platform mediation", { description: "The NOMOFEE team will review the full conversation." });
      setActive(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Escalation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-3 py-4 sm:px-4 sm:py-6">
      <SubHeader
        title="My Returns"
        onBack={onBack}
        action={
          <Button size="sm" className="bg-brand-gradient hover:brightness-110" onClick={() => setOpen(true)}>
            <RotateCcw className="mr-1.5 h-3.5 w-3.5" /> New request
          </Button>
        }
      />
      <p className="pb-3 text-sm text-slate-500">
        Return and exchange requests go straight to the seller, who manages them directly. Unresolved requests can be escalated to platform mediation.
      </p>

      {rows === null ? (
        <p className="py-8 text-center text-sm text-slate-400">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-slate-200/80 bg-card p-8 text-center shadow-soft-card">
          <RotateCcw className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-2 text-sm font-bold text-slate-900">No return requests</p>
          <p className="mt-1 text-xs text-slate-500">Need to return or exchange something? Start a request and the seller will respond.</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((r) => (
            <li key={r.id} className="rounded-xl border border-slate-200/80 bg-card p-4 shadow-soft-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-bold">
                    {r.orderNumber} <span className="font-medium text-slate-400">· {r.storeName ?? ""}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    <span className="capitalize">{r.type}</span> · opened {fmtDT(r.createdAt)}
                  </p>
                </div>
                <span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${STATUS_TONE[r.status] ?? "bg-slate-100 text-slate-600"}`}>
                  {r.status.replace(/_/g, " ")}
                </span>
              </div>
              <p className="mt-2 line-clamp-2 text-xs text-slate-500">{r.reason}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setActive(r)}>Conversation ({r.messages.length})</Button>
                {["requested", "info_requested"].includes(r.status) ? (
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => cancel(r.id)}>Cancel</Button>
                ) : null}
                {!r.escalatedAt && !["resolved", "rejected", "cancelled", "escalated"].includes(r.status) ? (
                  <Button size="sm" variant="ghost" className="text-rose-600" disabled={busy} onClick={() => escalate(r.id)}>
                    Escalate to NOMOFEE
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* new request dialog */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Return or exchange request</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Order</Label>
              <Select value={orderNumber} onValueChange={setOrderNumber}>
                <SelectTrigger aria-label="Order"><SelectValue placeholder={orders.length ? "Choose an order" : "No eligible orders"} /></SelectTrigger>
                <SelectContent className="max-h-64">
                  {orders.map((o) => (
                    <SelectItem key={o.id} value={o.orderNumber}>
                      {o.orderNumber} · {o.store.name} · RM {(o.totalMinor / 100).toFixed(2)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>Request type</Label>
              <Select value={type} onValueChange={(v) => setType(v as "return" | "exchange")}>
                <SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="return">Return (refund handled by the seller)</SelectItem>
                  <SelectItem value="exchange">Exchange</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1">
              <Label>What happened? (min 10 characters)</Label>
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Describe the issue — item condition, delivery problem…" />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={busy || !orderNumber || reason.trim().length < 10}>
              {busy ? "Sending…" : "Send to seller"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* conversation dialog */}
      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{active ? `${active.orderNumber} — ${active.type}` : ""}</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border bg-slate-50 p-3">
                {active.messages.map((m, i) => (
                  <div key={i} className="text-xs">
                    <p className="font-bold">
                      {m.senderName} <span className="font-normal text-slate-400">({m.senderType}, {fmtDT(m.createdAt)})</span>
                    </p>
                    <p className="text-slate-600">{m.body}</p>
                  </div>
                ))}
              </div>
              {active.resolutionNote ? (
                <p className="rounded-lg bg-teal-50 p-2.5 text-xs text-teal-800">Outcome: {active.resolutionNote}</p>
              ) : null}
              {!["resolved", "rejected", "cancelled"].includes(active.status) ? (
                <div className="flex gap-2">
                  <Textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Reply to the seller…" className="min-h-[44px]" />
                  <Button variant="outline" onClick={sendReply} disabled={busy || reply.trim().length < 1}>Send</Button>
                </div>
              ) : null}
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
  id: string; subject: string; status: string; storeName: string | null;
  escalatedAt: string | null; createdAt: string; updatedAt: string;
  messages: { authorType: string; authorLabel: string; body: string; createdAt: string }[];
};

export function BuyerComplaintsPanel({ onBack }: { onBack: () => void }) {
  const [rows, setRows] = useState<ComplaintRow[] | null>(null);
  const [open, setOpen] = useState(false);
  const [subject, setSubject] = useState("");
  const [text, setText] = useState("");
  const [active, setActive] = useState<ComplaintRow | null>(null);
  const [reply, setReply] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void fetchEnvelope<{ complaints: ComplaintRow[] }>("/api/me/complaints")
      .then((d) => setRows(d.data.complaints))
      .catch(() => setRows([]));
  }, []);
  useEffect(load, [load]);

  const submit = async () => {
    if (subject.trim().length < 4 || text.trim().length < 10) return;
    setBusy(true);
    try {
      await postJson("/api/me/complaints", { subject: subject.trim(), body: text.trim() });
      toast.success("Complaint filed", { description: "The seller has been notified and will respond first." });
      setOpen(false);
      setSubject("");
      setText("");
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not file complaint");
    } finally {
      setBusy(false);
    }
  };

  const refreshActive = async () => {
    if (!active) return;
    try {
      const d = await fetchEnvelope<{ complaints: ComplaintRow[] }>("/api/me/complaints");
      setRows(d.data.complaints);
      setActive(d.data.complaints.find((c) => c.id === active.id) ?? null);
    } catch {
      /* non-fatal */
    }
  };

  const sendReply = async () => {
    if (!active || reply.trim().length < 1) return;
    setBusy(true);
    try {
      await postJson(`/api/me/complaints/${active.id}/message`, { body: reply.trim() });
      setReply("");
      await refreshActive();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Message failed");
    } finally {
      setBusy(false);
    }
  };

  const escalate = async (id: string) => {
    setBusy(true);
    try {
      await postJson(`/api/me/complaints/${id}/escalate`, {});
      toast.success("Escalated to platform mediation");
      setActive(null);
      load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Escalation failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl flex-1 px-3 py-4 sm:px-4 sm:py-6">
      <SubHeader
        title="My Complaints"
        onBack={onBack}
        action={
          <Button size="sm" className="bg-brand-gradient hover:brightness-110" onClick={() => setOpen(true)}>
            <LifeBuoy className="mr-1.5 h-3.5 w-3.5" /> File complaint
          </Button>
        }
      />
      <p className="pb-3 text-sm text-slate-500">
        Complaints go to the seller first. If they can&apos;t resolve your issue, escalate it and the NOMOFEE team will mediate.
      </p>

      {rows === null ? (
        <p className="py-8 text-center text-sm text-slate-400">Loading…</p>
      ) : rows.length === 0 ? (
        <div className="rounded-xl border border-slate-200/80 bg-card p-8 text-center shadow-soft-card">
          <LifeBuoy className="mx-auto h-8 w-8 text-slate-300" />
          <p className="mt-2 text-sm font-bold text-slate-900">No complaints</p>
          <p className="mt-1 text-xs text-slate-500">Had a bad experience with a store? File a complaint and the seller will respond.</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {rows.map((c) => (
            <li key={c.id} className="rounded-xl border border-slate-200/80 bg-card p-4 shadow-soft-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-bold">{c.subject}</p>
                  <p className="text-xs text-slate-500">{c.storeName ?? ""} · {fmtDT(c.updatedAt)}</p>
                </div>
                <div className="flex items-center gap-1.5">
                  {c.escalatedAt ? (
                    <span className="rounded-full bg-rose-50 px-2.5 py-1 text-[11px] font-bold text-rose-700">escalated</span>
                  ) : null}
                  <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[11px] font-bold text-slate-600">{c.status}</span>
                </div>
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => setActive(c)}>Thread ({c.messages.length})</Button>
                {!c.escalatedAt && c.status !== "closed" ? (
                  <Button size="sm" variant="ghost" className="text-rose-600" disabled={busy} onClick={() => escalate(c.id)}>
                    Escalate to NOMOFEE
                  </Button>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>File a complaint</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1">
              <Label>Subject</Label>
              <Textarea
                className="min-h-[44px]"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                placeholder="Short summary (min 4 characters)"
              />
            </div>
            <div className="space-y-1">
              <Label>Details (min 10 characters)</Label>
              <Textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="What went wrong? Include your order number if relevant." />
            </div>
            <p className="text-[11px] text-slate-500">
              Tip: include your order number (e.g. NF-XXXXXX) so the complaint is linked to the right purchase automatically.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={submit} disabled={busy || subject.trim().length < 4 || text.trim().length < 10}>
              {busy ? "Filing…" : "File complaint"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{active?.subject}</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="max-h-56 space-y-2 overflow-y-auto rounded-lg border bg-slate-50 p-3">
                {active.messages.map((m, i) => (
                  <div key={i} className="text-xs">
                    <p className="font-bold">
                      {m.authorLabel} <span className="font-normal text-slate-400">({m.authorType}, {fmtDT(m.createdAt)})</span>
                    </p>
                    <p className="text-slate-600">{m.body}</p>
                  </div>
                ))}
              </div>
              {active.status !== "closed" ? (
                <div className="flex gap-2">
                  <Textarea value={reply} onChange={(e) => setReply(e.target.value)} placeholder="Reply…" className="min-h-[44px]" />
                  <Button variant="outline" onClick={sendReply} disabled={busy || reply.trim().length < 1}>Send</Button>
                </div>
              ) : (
                <p className="rounded-lg bg-slate-100 p-2.5 text-xs text-slate-600">This complaint is closed.</p>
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
