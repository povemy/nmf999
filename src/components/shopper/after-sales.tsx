"use client";

// ============================================================================
// BUYER AFTER-SALES PANELS (2026-12-05 refactor, Phase 4; strict inspection-
// gated policy rework 2026-12-12).
//  • BuyerReturnsPanel — "My Returns": submit return/exchange requests under
//    the strict policy (server-computed window verdict, six-code reason
//    taxonomy, mandatory unboxing evidence, same-price exchange variants,
//    out-of-window escalation), follow the conversation, cancel, escalate to
//    platform mediation when unresolved. Cancellation-type rows created by
//    the /cancel endpoint also land here.
//  • BuyerComplaintsPanel — file complaints against a store/order (routed to
//    the seller first), reply, escalate.
// Both panels live in the Me hub as the buyer's after-sales home.
// ============================================================================

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Camera, CircleX, LifeBuoy, Loader2, RotateCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ArrowLeft } from "lucide-react";
import { ApiFail, fetchEnvelope, postJson, notifyOrdersChanged } from "./ui-bits";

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
  id: string; orderNumber: string; storeName: string | null; type: string;
  /** Lifecycle-honest classification (2026-12-11): pre-delivery orders →
   *  "refund" (nothing to ship back); post-delivery → return/exchange. */
  effectiveType?: "refund" | "return" | "exchange"; orderStatus?: string | null;
  reason: string; status: string;
  resolutionNote: string | null; responseDueAt: string | null; respondedAt: string | null; resolvedAt: string | null;
  escalatedAt: string | null; createdAt: string; messages: ReturnMessage[];
};
type OrderOption = { id: string; orderNumber: string; store: { name: string }; status: string; totalMinor: number };

const fmtDT = (v: string | null) => (v ? new Date(v).toLocaleString("en-MY", { dateStyle: "medium", timeStyle: "short" }) : "—");

const STATUS_TONE: Record<string, string> = {
  requested: "bg-amber-50 text-amber-800",
  info_requested: "bg-amber-50 text-amber-800",
  awaiting_return: "bg-amber-50 text-amber-800",
  inspecting: "bg-amber-50 text-amber-800",
  admin_review: "bg-rose-50 text-rose-700",
  approved: "bg-teal-50 text-teal-800",
  escalated: "bg-rose-50 text-rose-700",
  resolved: "bg-teal-50 text-teal-800",
};

/** Status sub-labels for pre-delivery (effective-refund) rows. */
const CANCEL_STATUS_LABEL: Record<string, string> = {
  requested: "awaiting seller response",
  info_requested: "more info needed",
  admin_review: "under NOMOFEE review",
  escalated: "escalated to NOMOFEE",
  resolved: "resolved",
  rejected: "declined",
  cancelled: "cancelled",
};

const POST_DELIVERY_STATUSES = ["delivered", "received", "completed"];

/** Lifecycle-honest request label (2026-12-11): a request on an order that
 *  has not been delivered is a REFUND REQUEST (there is nothing to ship
 *  back); delivered orders keep the honest return/exchange wording. */
function effectiveTypeOf(r: ReturnRow): "refund" | "return" | "exchange" {
  if (r.effectiveType) return r.effectiveType;
  if (r.orderStatus && POST_DELIVERY_STATUSES.includes(r.orderStatus)) return r.type === "exchange" ? "exchange" : "return";
  return "refund";
}

const TYPE_NOUN: Record<string, string> = { refund: "Refund request", return: "Return request", exchange: "Exchange request" };

const requestTypeLabel = (r: ReturnRow) =>
  effectiveTypeOf(r) === "refund"
    ? `${TYPE_NOUN[effectiveTypeOf(r)]} — ${CANCEL_STATUS_LABEL[r.status] ?? r.status.replace(/_/g, " ")}`
    : `${TYPE_NOUN[effectiveTypeOf(r)] ?? r.type} — ${CANCEL_STATUS_LABEL[r.status] ?? r.status.replace(/_/g, " ")}`;

/** admin_review rows get a distinct platform-review badge, not the plain
 *  status text (the rose tone comes from STATUS_TONE). */
const statusBadgeLabel = (r: ReturnRow) => (r.status === "admin_review" ? "NOMOFEE review" : r.status.replace(/_/g, " "));

/** GET /api/me/orders/{n}/return-meta — the strict-policy dialog's single
 *  read: window verdict, reason taxonomy with availability flags, evidence
 *  requirements and the exchange variant pick list. */
type ReturnMetaT = {
  orderNumber: string;
  status: string;
  postDelivery: boolean;
  windowDays: number;
  inWindow: boolean;
  windowDeadline: string;
  windowAnchorSource: string;
  requiresSerialEvidence: boolean;
  singleLine: boolean;
  lineUnitPriceMinor: number | null;
  reasons: { code: string; label: string; faultParty: string; types: ("return" | "exchange")[]; available: boolean; unavailableWhy: string | null }[];
  variants: { id: string; name: string; optionName: string | null; optionValue: string | null; priceMinor: number; isActive: boolean; stock: number }[];
};

/** Out-of-window / not-yet-delivered escalation copy (policy §5.3). */
const WINDOW_CLOSED_COPY =
  "The 7-day self-serve return window for this order has closed. If the item is defective, Malaysian consumer law may still give you remedies within a reasonable time — contact support and we'll mediate with the seller.";

/** Evidence gate (§5.4) — required photo kinds + per-kind count cap. */
const EVIDENCE_MAX_PER_KIND = 3;

/** Read an image file as a JPEG data URL downscaled to ≤1024px @ ~0.8
 *  quality — keeps every evidence shot comfortably under the API's 1.2 MB
 *  per-image cap without the buyer needing to crop anything. */
function downscaleImageFile(file: File, maxDim = 1024, quality = 0.8): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the photo"));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error("That file is not a readable image"));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("Could not process the photo"));
          return;
        }
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  });
}

/** One required-photo uploader: a file input styled as a small button plus a
 *  tiny thumbnail row with remove buttons (≤3 images per kind). */
function EvidenceUploader({
  label,
  kind,
  values,
  busy,
  onFiles,
  onRemove,
}: {
  label: string;
  kind: string;
  values: string[];
  busy: boolean;
  onFiles: (files: FileList | null) => void;
  onRemove: (index: number) => void;
}) {
  const inputId = `evidence-${kind}`;
  const full = values.length >= EVIDENCE_MAX_PER_KIND;
  return (
    <div className="space-y-1.5">
      <Label htmlFor={inputId} className="text-xs font-semibold">
        {label}
      </Label>
      <div className="flex flex-wrap items-center gap-2">
        <label
          htmlFor={inputId}
          className={`inline-flex min-h-[32px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-bold text-slate-600 shadow-sm transition-colors hover:border-teal-400 hover:text-teal-700 ${
            busy || full ? "pointer-events-none opacity-50" : ""
          }`}
        >
          <Camera className="h-3.5 w-3.5" aria-hidden="true" />
          {values.length}/{EVIDENCE_MAX_PER_KIND}
        </label>
        {values.map((src, i) => (
          <span key={`${kind}-${i}`} className="relative">
            <img src={src} alt={`${label} ${i + 1} of ${values.length}`} className="h-10 w-10 rounded-md border border-slate-200 bg-slate-50 object-cover" />
            <button
              type="button"
              onClick={() => onRemove(i)}
              disabled={busy}
              aria-label={`Remove photo ${i + 1} from ${label}`}
              className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-slate-900 text-white shadow-sm transition-colors hover:bg-rose-600"
            >
              <X className="h-2.5 w-2.5" aria-hidden="true" />
            </button>
          </span>
        ))}
      </div>
      <input
        id={inputId}
        type="file"
        accept="image/*"
        multiple
        className="hidden"
        disabled={busy || full}
        onChange={(e) => {
          onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}

export function BuyerReturnsPanel({ onBack }: { onBack: () => void }) {
  const [rows, setRows] = useState<ReturnRow[] | null>(null);
  const [orders, setOrders] = useState<OrderOption[]>([]);
  const [open, setOpen] = useState(false);
  const [orderNumber, setOrderNumber] = useState("");
  const [type, setType] = useState<"return" | "exchange">("return");
  const [reason, setReason] = useState("");
  const [reasonCode, setReasonCode] = useState("");
  const [replacementVariantId, setReplacementVariantId] = useState("");
  /** Evidence photos by kind — data URLs already downscaled for upload. */
  const [evidence, setEvidence] = useState<Record<string, string[]>>({});
  const [uploading, setUploading] = useState<string | null>(null);
  const [meta, setMeta] = useState<ReturnMetaT | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);
  /** Ordered variant of the (single-line) order — excluded from the exchange
   *  pick list; best-effort, the server re-validates anyway. */
  const [orderedVariantId, setOrderedVariantId] = useState<string | null>(null);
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

  // Strict-policy meta for the selected order — window verdict, reason list,
  // evidence requirements, exchange support — fetched the moment an order is
  // picked so the form is gated BEFORE anything is submitted.
  useEffect(() => {
    if (!orderNumber) {
      setMeta(null);
      setMetaError(null);
      setMetaLoading(false);
      return;
    }
    let alive = true;
    setMetaLoading(true);
    setMetaError(null);
    setOrderedVariantId(null);
    setReasonCode("");
    setReplacementVariantId("");
    setEvidence({});
    void fetchEnvelope<ReturnMetaT>(`/api/me/orders/${encodeURIComponent(orderNumber)}/return-meta`)
      .then((d) => {
        if (alive) setMeta(d.data);
      })
      .catch((e) => {
        if (alive) {
          setMeta(null);
          setMetaError(e instanceof Error ? e.message : "Could not load the return window for this order");
        }
      })
      .finally(() => {
        if (alive) setMetaLoading(false);
      });
    // The ordered variant (excluded from the exchange pick list) rides the
    // order-detail endpoint — return-meta doesn't expose it. Best-effort: on
    // failure the server-side same-variant guard still applies.
    void fetchEnvelope<{ items: { variantId: string | null }[] }>(`/api/me/orders/${encodeURIComponent(orderNumber)}`)
      .then((d) => {
        if (alive) setOrderedVariantId(d.data.items[0]?.variantId ?? null);
      })
      .catch(() => {
        /* non-fatal — see above */
      });
    return () => {
      alive = false;
    };
  }, [orderNumber]);

  // A reason must be valid for the chosen type — drop it when switching.
  const changeType = (v: string) => {
    const t: "return" | "exchange" = v === "exchange" ? "exchange" : "return";
    setType(t);
    setReasonCode((rc) => (rc && meta?.reasons.find((r) => r.code === rc)?.types.includes(t) ? rc : ""));
    if (t !== "exchange") setReplacementVariantId("");
  };

  const addEvidence = async (kind: string, files: FileList | null) => {
    if (!files || files.length === 0) return;
    const room = EVIDENCE_MAX_PER_KIND - (evidence[kind]?.length ?? 0);
    if (room <= 0) {
      toast.error(`Up to ${EVIDENCE_MAX_PER_KIND} photos per section`);
      return;
    }
    const picked = Array.from(files)
      .filter((f) => f.type.startsWith("image/"))
      .slice(0, room);
    if (picked.length === 0) return;
    setUploading(kind);
    try {
      const urls: string[] = [];
      for (const f of picked) urls.push(await downscaleImageFile(f));
      setEvidence((prev) => ({ ...prev, [kind]: [...(prev[kind] ?? []), ...urls] }));
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not add the photo");
    } finally {
      setUploading(null);
    }
  };

  const removeEvidence = (kind: string, index: number) => {
    setEvidence((prev) => ({ ...prev, [kind]: (prev[kind] ?? []).filter((_, i) => i !== index) }));
  };

  // Window/form gating — everything derived from the server's meta verdict.
  // PRE-DELIVERY (2026-12-11 fix): the order has not shipped — a return/
  // exchange is impossible (nothing to send back). The dialog says so and
  // offers the instant CANCEL-REFUND path instead of the old misleading
  // "window closed" copy. windowClosed now only covers genuinely-delivered
  // orders whose 7-day window has passed.
  const preDelivery = !!meta && !meta.postDelivery;
  const windowClosed = !!meta && meta.postDelivery && !meta.inWindow;
  const formBlocked = preDelivery || windowClosed;
  const reasonOptions = meta ? meta.reasons.filter((r) => r.types.includes(type)) : [];
  const requiredEvidence: { kind: string; label: string }[] = meta
    ? [
        { kind: "fault_item", label: "Item photos (required)" },
        { kind: "inner_packaging", label: "Inner packaging (required)" },
        { kind: "outer_parcel", label: "Outer parcel with waybill (required)" },
        ...(meta.requiresSerialEvidence ? [{ kind: "batch_serial", label: "Batch / serial number (required)" }] : []),
      ]
    : [];
  const evidenceReady = ["fault_item", "inner_packaging", "outer_parcel", ...(meta?.requiresSerialEvidence ? ["batch_serial"] : [])].every(
    (k) => (evidence[k]?.length ?? 0) > 0
  );
  const exchangeVariants =
    meta?.singleLine && meta.lineUnitPriceMinor != null
      ? meta.variants.filter((v) => v.isActive && v.priceMinor === meta.lineUnitPriceMinor && v.id !== orderedVariantId)
      : [];
  const formReady =
    !!meta &&
    !formBlocked &&
    !!reasonCode &&
    evidenceReady &&
    reason.trim().length >= 10 &&
    (type === "return" || (meta.singleLine && !!replacementVariantId));

  const submit = async () => {
    if (!orderNumber || !formReady) return;
    setBusy(true);
    try {
      await postJson(`/api/me/orders/${orderNumber}/return-request`, {
        type,
        reason: reason.trim(),
        reasonCode,
        evidence: Object.entries(evidence).flatMap(([kind, medias]) => medias.map((media) => ({ kind, media }))),
        ...(type === "exchange" ? { replacementVariantId } : {}),
      });
      toast.success("Request sent to the seller", { description: "You'll be notified when they respond." });
      setOpen(false);
      setOrderNumber("");
      setReason("");
      setReasonCode("");
      setReplacementVariantId("");
      setEvidence({});
      load();
    } catch (e) {
      if (e instanceof ApiFail && e.code === "EVIDENCE_REQUIRED") {
        toast.error("Some required photos are missing", { description: e.message });
      } else if (e instanceof ApiFail && e.code === "WINDOW_CLOSED") {
        // The server re-evaluated the window at submit time — flip the dialog
        // to the out-of-window escalation card.
        setMeta((m) => (m ? { ...m, inWindow: false } : m));
      } else {
        // REASON_NOT_ALLOWED / RETURN_EXISTS / INVALID_STATUS … — the API
        // envelope's message is already buyer-readable.
        toast.error(e instanceof Error ? e.message : "Could not submit request");
      }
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
      toast.error(e instanceof Error ? e.message : "Could not cancel");
    } finally {
      setBusy(false);
    }
  };

  /** PRE-DELIVERY CANCEL (2026-12-11) — the instant cancel-refund path
   *  (returns spec §5.1 C1) for orders that have not shipped. The server
   *  decides the outcome (instant cancel + auto refund, admin review, or
   *  seller review); the UI relays it exactly like the Me-hub cancel flow. */
  const cancelOrderNow = async (orderNumber: string): Promise<boolean> => {
    setBusy(true);
    try {
      const res = await postJson<{
        outcome: "cancelled" | "admin_review" | "seller_review";
        refund?: { status: string } | null;
      }>(`/api/me/orders/${encodeURIComponent(orderNumber)}/cancel`, {});
      if (res.outcome === "cancelled") {
        toast.success("Order cancelled", {
          description:
            res.refund?.status === "processed"
              ? "Your refund has been processed."
              : "Your refund has been filed and is awaiting admin processing.",
        });
      } else if (res.outcome === "admin_review") {
        toast.success("Cancellation sent to NOMOFEE", { description: "We'll verify the courier status and process your refund." });
      } else {
        toast.success("Refund request sent to the seller", { description: "They respond within 48 hours." });
      }
      setOpen(false);
      setOrderNumber("");
      load();
      // Me-hub badges (To Ship etc.) must drop this order immediately — the
      // 45s-freshness cache store would otherwise serve the pre-cancel counts.
      notifyOrdersChanged();
      return true;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel the order");
      return false;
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
                    <span className="capitalize">{requestTypeLabel(r)}</span> · opened {fmtDT(r.createdAt)}
                  </p>
                </div>
                <span className={`rounded-full px-2.5 py-1 text-[11px] font-bold ${STATUS_TONE[r.status] ?? "bg-slate-100 text-slate-600"}`}>
                  {statusBadgeLabel(r)}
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

      {/* new request dialog — strict inspection-gated policy flow: order →
          window verdict → type/reason (server-gated) → required evidence →
          exchange variant → description */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Return or exchange request</DialogTitle>
            <DialogDescription className="text-xs">
              Return and exchange requests are reviewed by the seller within 48 hours.
            </DialogDescription>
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

            {!orderNumber ? null : metaLoading ? (
              <p className="flex items-center gap-2 py-3 text-sm text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Checking this order&apos;s return window…
              </p>
            ) : metaError ? (
              <p className="rounded-lg bg-rose-50 p-2.5 text-xs text-rose-700">{metaError}</p>
            ) : meta && preDelivery ? (
              <div className="space-y-3 rounded-xl border border-teal-200 bg-teal-50 p-3.5">
                <div>
                  <p className="text-sm font-bold text-teal-900">This order hasn&rsquo;t been delivered yet</p>
                  <p className="mt-1 text-xs leading-relaxed text-teal-800">
                    Return and exchange requests are for delivered orders — there&rsquo;s nothing to send back yet. If you
                    no longer want it, you can cancel this order now for a full refund (only while the seller hasn&rsquo;t
                    started packing).
                  </p>
                </div>
                <Button
                  onClick={() => void cancelOrderNow(orderNumber)}
                  disabled={busy}
                  className="min-h-[44px] w-full gap-2 bg-brand-gradient-deep text-white hover:brightness-110"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <CircleX className="h-4 w-4" aria-hidden="true" />}
                  {busy ? "Cancelling…" : "Cancel order — full refund"}
                </Button>
              </div>
            ) : meta && windowClosed ? (
              <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs leading-relaxed text-amber-900">
                {WINDOW_CLOSED_COPY}
              </div>
            ) : meta ? (
              <>
                <p className="text-[11px] text-slate-400">
                  Return window closes {new Date(meta.windowDeadline).toLocaleDateString("en-MY", { dateStyle: "medium" })}
                </p>
                <div className="space-y-1">
                  <Label>Request type</Label>
                  <Select value={type} onValueChange={changeType}>
                    <SelectTrigger aria-label="Type"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="return">Return (refund)</SelectItem>
                      <SelectItem value="exchange">Exchange</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1">
                  <Label>Reason</Label>
                  <Select value={reasonCode} onValueChange={setReasonCode}>
                    <SelectTrigger aria-label="Reason"><SelectValue placeholder="Choose what went wrong" /></SelectTrigger>
                    <SelectContent className="max-h-64">
                      {reasonOptions.map((r) => (
                        <SelectItem key={r.code} value={r.code} disabled={!r.available}>
                          {r.label}
                          {!r.available && r.unavailableWhy ? ` — ${r.unavailableWhy}` : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="space-y-2.5 rounded-lg bg-slate-50 p-3">
                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Requests are reviewed by the seller within 48 hours. Photos of the item, the inner packaging and the outer parcel
                    (waybill visible) are required. Refunds are released after the seller inspects the return.
                  </p>
                  {requiredEvidence.map((k) => (
                    <EvidenceUploader
                      key={k.kind}
                      label={k.label}
                      kind={k.kind}
                      values={evidence[k.kind] ?? []}
                      busy={busy || uploading === k.kind}
                      onFiles={(files) => void addEvidence(k.kind, files)}
                      onRemove={(i) => removeEvidence(k.kind, i)}
                    />
                  ))}
                </div>

                {type === "exchange" ? (
                  !meta.singleLine ? (
                    <p className="rounded-lg bg-slate-100 p-2.5 text-xs text-slate-600">
                      Exchanges are currently available for single-item orders — contact the seller for multi-item orders.
                    </p>
                  ) : exchangeVariants.length === 0 ? (
                    <p className="rounded-lg bg-slate-100 p-2.5 text-xs text-slate-600">
                      No same-price variants are available to exchange right now — contact the seller for alternatives.
                    </p>
                  ) : (
                    <div className="space-y-1">
                      <Label>Replacement variant</Label>
                      <Select value={replacementVariantId} onValueChange={setReplacementVariantId}>
                        <SelectTrigger aria-label="Replacement variant"><SelectValue placeholder="Choose the replacement" /></SelectTrigger>
                        <SelectContent className="max-h-64">
                          {exchangeVariants.map((v) => (
                            <SelectItem key={v.id} value={v.id}>
                              {v.name}
                              {v.optionValue ? ` (${v.optionValue})` : ""} — RM {(v.priceMinor / 100).toFixed(2)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )
                ) : null}

                <div className="space-y-1">
                  <Label>What happened? (min 10 characters)</Label>
                  <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Describe the issue — item condition, delivery problem…" />
                </div>
              </>
            ) : null}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            {meta && !formBlocked ? (
              <Button onClick={submit} disabled={busy || !formReady}>
                {busy ? "Sending…" : "Send to seller"}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* conversation dialog */}
      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{active ? `${active.orderNumber} — ${active.type === "cancel" ? "Cancellation" : active.type}` : ""}</DialogTitle>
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
