"use client";

// ============================================================================
// ADMIN SELLER PERFORMANCE CONSOLE (fulfilment spec §4.4 / Phase 3,
// 2026-12-12 build).
//  • SellerPerformanceView — fulfilment-commitment violation events on a
//    rolling 30-day penalty ladder. Phase 1 is record + notify + admin-waive
//    ONLY (alert-only console — enforcement actions stay with admins);
//    automated enforcement (ranking demotion, listing moderation) lands in
//    Phase 2 after data accumulates.
//  • Waived events NEVER count toward the ladder (the evidence waiver —
//    e.g. genuine courier problems with supporting evidence, or a
//    courier-integration outage window auto-waived by the sweep).
// ============================================================================

import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Gauge, ListChecks, ShieldCheck } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { apiSend, useApi } from "./use-api";
import {
  EmptyState,
  ErrorState,
  PageHeader,
  ScrollY,
  TableSkeleton,
  TONE_CLASS,
  fmtDT,
} from "./ui-bits";

/* ----------------------------------------------------------------- types */

type PerfEventType =
  | "order_not_acknowledged"
  | "late_collection"
  | "missed_fulfilment_protection"
  | "false_shipment_claim";

type LadderStage = "clear" | "warning" | "standing_penalty" | "moderation" | "suspend_recommend";

type PerfEventRow = {
  id: string;
  sellerId: string;
  storeId: string;
  storeName: string | null;
  storeStatus: string | null;
  sellerEmail: string | null;
  sellerStatus: string | null;
  type: PerfEventType;
  orderId: string | null;
  orderNumber: string | null;
  delayMinutes: number | null;
  evidenceJson: string;
  waivedAt: string | null;
  waivedBy: string | null;
  waivedReason: string | null;
  countsTowardLadder: boolean;
  createdAt: string;
};

type SellerLadderRow = {
  sellerId: string;
  events30d: number;
  ladder: { stage: LadderStage; action: string | null };
};

type PerfPayload = { windowDays: number; sellers: SellerLadderRow[]; events: PerfEventRow[] };

/* ------------------------------------------------------------ ladder meta */

const TYPE_LABEL: Record<PerfEventType, string> = {
  order_not_acknowledged: "Order not acknowledged",
  late_collection: "Late collection",
  missed_fulfilment_protection: "Missed-fulfilment protection engaged",
  false_shipment_claim: "False shipment claim",
};

const STAGE_META: Record<LadderStage, { label: string; className: string }> = {
  clear: { label: "Clear", className: TONE_CLASS.emerald },
  warning: { label: "Warning", className: TONE_CLASS.amber },
  standing_penalty: {
    label: "Standing penalty",
    className: "border-orange-200/70 bg-orange-50 text-orange-700 dark:border-orange-900 dark:bg-orange-950/60 dark:text-orange-300",
  },
  moderation: { label: "Moderation", className: TONE_CLASS.red },
  suspend_recommend: {
    label: "Suspension recommended",
    className: "border-red-300 bg-red-100 font-bold text-red-800 dark:border-red-800 dark:bg-red-950/70 dark:text-red-200",
  },
};

const LADDER_STEPS = [
  { range: "1 event / 30d", effect: "Warning notification to the seller" },
  { range: "2–3 events / 30d", effect: "Standing penalty — search-ranking demotion (Phase 2)" },
  { range: "4–5 events / 30d", effect: "Moderation reinstated for new listings (Phase 2)" },
  { range: "6+ events / 30d", effect: "Suspension recommendation — never automatic" },
];

/* ------------------------------------------------------------ main view */

export function SellerPerformanceView() {
  const list = useApi<PerfPayload>("/api/admin/seller-performance");
  const [waiveTarget, setWaiveTarget] = useState<PerfEventRow | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  const events = list.data?.events ?? [];
  const sellers = list.data?.sellers ?? [];
  const windowDays = list.data?.windowDays ?? 30;

  // The ladder rows carry only sellerId — resolve the store label from the
  // event rows (newest event wins, matching the table's newest-first order).
  const storeBySeller = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of events) if (!m.has(e.sellerId) && e.storeName) m.set(e.sellerId, e.storeName);
    return m;
  }, [events]);

  const flagged = sellers.filter((s) => s.events30d > 0);

  const waive = async () => {
    if (!waiveTarget) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/seller-performance/${waiveTarget.id}/waive`, "POST", { reason: reason.trim() });
      toast.success("Event waived — it no longer counts toward the ladder");
      setWaiveTarget(null);
      setReason("");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Waiver failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Seller Performance"
        description="Fulfilment commitment violations (30-day ladder). Waived events never count. Alert-only — enforcement actions stay with admins."
      />

      {/* ------------------------------------------------------ ladder legend */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base">
            <Gauge className="h-4 w-4" /> Penalty ladder ({windowDays}-day window)
          </CardTitle>
          <CardDescription>
            Counts un-waived events in the last {windowDays} days per seller. Phase 1 is alert-only — the automated
            enforcement steps below land in Phase 2; suspension is always an admin decision.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-2 p-4 pt-0 sm:grid-cols-2 sm:p-6 sm:pt-0">
          {LADDER_STEPS.map((s) => (
            <div key={s.range} className="flex items-baseline gap-2 rounded-lg border bg-muted/20 px-3 py-2 text-xs">
              <span className="font-semibold tabular-nums">{s.range}</span>
              <span className="text-muted-foreground">→ {s.effect}</span>
            </div>
          ))}
        </CardContent>
      </Card>

      {/* --------------------------------------------------- flagged sellers */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base">
            <ShieldCheck className="h-4 w-4" /> Sellers on the ladder
          </CardTitle>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.data && flagged.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No sellers with counting events in the last {windowDays} days — everyone is clear.
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {flagged.map((s) => (
                <Tooltip key={s.sellerId}>
                  <TooltipTrigger asChild>
                    <Badge variant="outline" className={cn(STAGE_META[s.ladder.stage].className, "gap-1 px-2.5 py-1 text-xs")}>
                      {storeBySeller.get(s.sellerId) ?? s.sellerId.slice(0, 10)} · {s.events30d} in {windowDays}d ·{" "}
                      {STAGE_META[s.ladder.stage].label}
                    </Badge>
                  </TooltipTrigger>
                  {s.ladder.action ? <TooltipContent className="max-w-xs">{s.ladder.action}</TooltipContent> : null}
                </Tooltip>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ------------------------------------------------------ events table */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-base">
            <ListChecks className="h-4 w-4" /> Violation events
          </CardTitle>
          <CardDescription>
            {list.data
              ? `${events.length} recorded · ${events.filter((e) => e.countsTowardLadder).length} counting toward the ladder`
              : "Fulfilment commitment violations, newest first."}
          </CardDescription>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.error ? (
            <ErrorState message={list.error} onRetry={list.refetch} />
          ) : list.loading ? (
            <TableSkeleton rows={6} cols={7} />
          ) : events.length === 0 ? (
            <EmptyState
              title="No performance events"
              hint="Fulfilment-commitment violations (unacknowledged orders, late collections, missed fulfilments) appear here."
            />
          ) : (
            <ScrollY className="max-h-96 rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Date</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Order</TableHead>
                    <TableHead>Store</TableHead>
                    <TableHead>Seller</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Waive</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {events.map((e) => (
                    <TableRow key={e.id} className={cn(e.waivedAt && "opacity-60")}>
                      <TableCell className="whitespace-nowrap text-xs">{fmtDT(e.createdAt)}</TableCell>
                      <TableCell className="text-xs font-medium">
                        {TYPE_LABEL[e.type] ?? e.type.replace(/_/g, " ")}
                        {e.type === "late_collection" && e.delayMinutes != null ? (
                          <span className="font-normal text-muted-foreground"> · {e.delayMinutes}m late</span>
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{e.orderNumber ?? "—"}</TableCell>
                      <TableCell className="max-w-40 truncate text-xs" title={e.storeName ?? ""}>{e.storeName ?? "—"}</TableCell>
                      <TableCell className="max-w-44 truncate text-xs text-muted-foreground" title={e.sellerEmail ?? ""}>
                        {e.sellerEmail ?? "—"}
                      </TableCell>
                      <TableCell>
                        {e.waivedAt ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge variant="outline" className={cn(TONE_CLASS.slate, "cursor-help")}>Waived</Badge>
                            </TooltipTrigger>
                            <TooltipContent className="max-w-xs">
                              Waived{e.waivedBy ? ` by ${e.waivedBy}` : ""}
                              {e.waivedAt ? ` on ${fmtDT(e.waivedAt)}` : ""} — {e.waivedReason ?? "no reason recorded"}
                            </TooltipContent>
                          </Tooltip>
                        ) : e.countsTowardLadder ? (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge variant="outline" className={TONE_CLASS.teal}>Active</Badge>
                            </TooltipTrigger>
                            <TooltipContent>Counts toward the {windowDays}-day ladder</TooltipContent>
                          </Tooltip>
                        ) : (
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Badge variant="outline" className={TONE_CLASS.slate}>Active</Badge>
                            </TooltipTrigger>
                            <TooltipContent>
                              Outside the {windowDays}-day window — does not count toward the ladder
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
                        {e.waivedAt ? (
                          <span className="text-xs text-muted-foreground">—</span>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            className="min-h-[44px] sm:min-h-0"
                            onClick={() => { setWaiveTarget(e); setReason(""); }}
                          >
                            Waive
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </ScrollY>
          )}
        </CardContent>
      </Card>

      {/* ------------------------------------------------------- waive dialog */}
      <Dialog open={!!waiveTarget} onOpenChange={(o) => { if (!o) { setWaiveTarget(null); setReason(""); } }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Waive performance event</DialogTitle>
            <DialogDescription>
              {waiveTarget
                ? `${TYPE_LABEL[waiveTarget.type] ?? waiveTarget.type}${waiveTarget.orderNumber ? ` · ${waiveTarget.orderNumber}` : ""} — the event will no longer count toward the seller's ${windowDays}-day ladder.`
                : "The event will no longer count toward the seller's ladder."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label>Reason (required, min 4 characters — audit material)</Label>
            <Textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={4}
              placeholder="e.g. Courier integration outage confirmed for this window — not the seller's fault."
            />
          </div>
          <DialogFooter>
            <Button variant="outline" className="min-h-[44px] sm:min-h-0" disabled={busy} onClick={() => setWaiveTarget(null)}>
              Cancel
            </Button>
            <Button
              className="min-h-[44px] sm:min-h-0"
              disabled={busy || reason.trim().length < 4}
              onClick={() => void waive()}
            >
              {busy ? "Waiving…" : "Waive event"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
