"use client";

// ============================================================================
// ADMIN AFTER-SALES CONSOLE (2026-12-05 refactor, Phase 4/6).
//  • ReturnsView — platform-wide returns/exchanges oversight; mediation for
//    escalated requests (seller-managed model; NOMOFEE intervenes on escalation)
//  • FraudReportsView — fraud investigation queue (seller-requested + admin)
//  • ProductReportsView — counterfeit/prohibited enforcement queue with ban
// ============================================================================

import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Ban, PackageSearch, RotateCcw, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatMinor } from "@/lib/money";
import { apiSend, useApi } from "./use-api";
import { EmptyState, ErrorState, PageHeader, TONE_CLASS, fmtDT } from "./ui-bits";

type ReturnRow = {
  id: string; orderNumber: string; orderId: string; orderStatus: string | null; orderTotalMinor: number | null;
  storeName: string | null; buyerEmail: string | null; type: string; reason: string; status: string;
  resolutionNote: string | null; responseDueAt: string | null; responseOverdue: boolean;
  respondedAt: string | null; resolvedAt: string | null; escalatedAt: string | null; createdAt: string;
  messages: { senderType: string; senderName: string; body: string; createdAt: string }[];
};

const STATUS_TONE: Record<string, string> = {
  requested: TONE_CLASS.amber,
  info_requested: TONE_CLASS.amber,
  approved: TONE_CLASS.teal,
  rejected: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
  cancelled: "",
  escalated: "bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300",
  resolved: TONE_CLASS.teal,
};

export function ReturnsView() {
  const [status, setStatus] = useState("all");
  const list = useApi<{ returns: ReturnRow[] }>(`/api/admin/returns${status !== "all" ? `?status=${status}` : ""}`);
  const [mediation, setMediation] = useState<ReturnRow | null>(null);
  const [outcome, setOutcome] = useState("resolved");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const resolve = async () => {
    if (!mediation) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/returns/${mediation.id}/resolve`, "POST", { outcome, note });
      toast.success("Mediation outcome recorded");
      setMediation(null);
      setNote("");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Mediation failed");
    } finally {
      setBusy(false);
    }
  };

  const rows = list.data?.returns ?? [];

  return (
    <div className="space-y-4">
      <PageHeader title="Returns & Exchanges" description="Seller-managed returns with platform mediation for escalated cases. Money moves only through the refund flow — never here." />
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="text-base">All return requests</CardTitle>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="h-8 w-40" aria-label="Status filter"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="requested">Requested</SelectItem>
                <SelectItem value="info_requested">Info requested</SelectItem>
                <SelectItem value="approved">Approved</SelectItem>
                <SelectItem value="escalated">Escalated (mediation)</SelectItem>
                <SelectItem value="resolved">Resolved</SelectItem>
                <SelectItem value="rejected">Rejected</SelectItem>
                <SelectItem value="cancelled">Cancelled</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.error ? (
            <ErrorState message={list.error} onRetry={list.refetch} />
          ) : rows.length === 0 ? (
            <EmptyState title="No return requests" hint="Buyer return/exchange requests appear here, routed to their sellers first." />
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Order</TableHead>
                    <TableHead>Type / reason</TableHead>
                    <TableHead>Store</TableHead>
                    <TableHead>Seller SLA</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Mediation</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <p className="font-medium">{r.orderNumber}</p>
                        <p className="text-[11px] text-muted-foreground">{r.orderTotalMinor != null ? formatMinor(r.orderTotalMinor) : ""} · {fmtDT(r.createdAt)}</p>
                      </TableCell>
                      <TableCell className="max-w-64">
                        <Badge variant="outline" className="mb-1 capitalize">{r.type}</Badge>
                        <p className="truncate text-xs text-muted-foreground" title={r.reason}>{r.reason}</p>
                      </TableCell>
                      <TableCell className="text-xs">{r.storeName ?? "—"}</TableCell>
                      <TableCell className="text-xs">
                        {r.escalatedAt ? (
                          <span className="text-red-600 dark:text-red-400">escalated {fmtDT(r.escalatedAt)}</span>
                        ) : r.responseOverdue ? (
                          <Badge className={STATUS_TONE.escalated}>overdue</Badge>
                        ) : r.respondedAt ? (
                          <span className="text-muted-foreground">answered</span>
                        ) : (
                          <span className="text-muted-foreground">due {r.responseDueAt ? fmtDT(r.responseDueAt) : "—"}</span>
                        )}
                      </TableCell>
                      <TableCell><Badge className={STATUS_TONE[r.status] ?? ""} variant={r.status === "cancelled" ? "outline" : "default"}>{r.status.replace("_", " ")}</Badge></TableCell>
                      <TableCell className="text-right">
                        {r.status === "escalated" ? (
                          <Button size="sm" variant="outline" onClick={() => { setMediation(r); setOutcome("resolved"); setNote(""); }}>
                            Mediate
                          </Button>
                        ) : (
                          <span className="text-xs text-muted-foreground">—</span>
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

      <Dialog open={!!mediation} onOpenChange={(o) => !o && setMediation(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>Platform mediation — {mediation?.orderNumber}</DialogTitle>
          </DialogHeader>
          {mediation ? (
            <div className="space-y-3">
              <div className="max-h-52 space-y-2 overflow-y-auto rounded-lg border bg-muted/20 p-3">
                {mediation.messages.map((m, i) => (
                  <div key={i} className="text-xs">
                    <p className="font-medium">{m.senderName} <span className="text-muted-foreground">({m.senderType}, {fmtDT(m.createdAt)})</span></p>
                    <p className="text-muted-foreground">{m.body}</p>
                  </div>
                ))}
              </div>
              <div className="space-y-1">
                <Label>Outcome</Label>
                <Select value={outcome} onValueChange={setOutcome}>
                  <SelectTrigger aria-label="Outcome"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="resolved">Resolve in buyer&apos;s favour</SelectItem>
                    <SelectItem value="rejected">Resolve in seller&apos;s favour</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Mediation note (visible to both parties)</Label>
                <Textarea value={note} onChange={(e) => setNote(e.target.value)} placeholder="Decision rationale, evidence reviewed, required follow-up (refund via seller refund flow if awarded)…" />
              </div>
              <p className="text-[11px] text-muted-foreground">
                Mediation does not move money. If a refund is awarded, the seller files a refund request through the standard admin-gated refund flow.
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setMediation(null)}>Cancel</Button>
            <Button onClick={resolve} disabled={busy || note.trim().length < 4}>{busy ? "Recording…" : "Record outcome"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------------ fraud queue */

type FraudRow = {
  id: string; reporterType: string; sellerName: string | null; sellerEmail: string | null; storeName: string | null;
  orderNumber: string | null; buyerEmail: string | null; category: string; description: string; evidence: string[];
  status: string; findings: string | null; assignedEmail: string | null; resolvedAt: string | null; createdAt: string;
};

export function FraudReportsView() {
  const [status, setStatus] = useState("all");
  const list = useApi<{ reports: FraudRow[] }>(`/api/admin/fraud-reports${status !== "all" ? `?status=${status}` : ""}`);
  const [active, setActive] = useState<FraudRow | null>(null);
  const [next, setNext] = useState("investigating");
  const [findings, setFindings] = useState("");
  const [busy, setBusy] = useState(false);

  const update = async () => {
    if (!active) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/fraud-reports/${active.id}`, "PATCH", {
        status: next,
        findings: findings.trim() || undefined,
      });
      toast.success("Fraud case updated");
      setActive(null);
      setFindings("");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  const rows = list.data?.reports ?? [];

  return (
    <div className="space-y-4">
      <PageHeader title="Fraud Investigations" description="Seller-requested investigations and platform-wide suspicious-activity cases. Payment security monitoring continues as the automated baseline." />
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base"><ShieldAlert className="h-4 w-4" /> Investigation queue</CardTitle>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="h-8 w-40" aria-label="Status filter"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="submitted">Submitted</SelectItem>
                <SelectItem value="investigating">Investigating</SelectItem>
                <SelectItem value="resolved">Resolved</SelectItem>
                <SelectItem value="dismissed">Dismissed</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.error ? (
            <ErrorState message={list.error} onRetry={list.refetch} />
          ) : rows.length === 0 ? (
            <EmptyState title="No fraud cases" hint="Seller-submitted investigations appear here." />
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Case</TableHead>
                    <TableHead>Seller / store</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <p className="text-xs font-medium">{r.orderNumber ? `Order ${r.orderNumber}` : "General"}</p>
                        <p className="max-w-56 truncate text-[11px] text-muted-foreground" title={r.description}>{r.description}</p>
                        <p className="text-[11px] text-muted-foreground">{fmtDT(r.createdAt)}</p>
                      </TableCell>
                      <TableCell className="text-xs">
                        <p>{r.sellerName ?? "—"}</p>
                        <p className="text-muted-foreground">{r.storeName ?? ""}</p>
                      </TableCell>
                      <TableCell><Badge variant="outline" className="capitalize">{r.category.replace(/_/g, " ")}</Badge></TableCell>
                      <TableCell>
                        <Badge className={r.status === "resolved" ? TONE_CLASS.teal : r.status === "dismissed" ? "" : TONE_CLASS.amber} variant={r.status === "dismissed" ? "outline" : "default"}>
                          {r.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => { setActive(r); setNext(r.status === "submitted" ? "investigating" : "resolved"); setFindings(r.findings ?? ""); }}>
                          Investigate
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

      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><AlertTriangle className="h-4 w-4 text-amber-500" /> Fraud investigation</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="rounded-lg border bg-muted/20 p-3 text-xs">
                <p><span className="font-medium">Seller:</span> {active.sellerName ?? "—"} ({active.sellerEmail ?? "—"})</p>
                {active.orderNumber ? <p><span className="font-medium">Order:</span> {active.orderNumber}</p> : null}
                {active.buyerEmail ? <p><span className="font-medium">Buyer:</span> {active.buyerEmail}</p> : null}
                <p className="mt-1.5 whitespace-pre-wrap text-muted-foreground">{active.description}</p>
              </div>
              <div className="space-y-1">
                <Label>Status</Label>
                <Select value={next} onValueChange={setNext}>
                  <SelectTrigger aria-label="Status"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="investigating">Investigating</SelectItem>
                    <SelectItem value="resolved">Resolved</SelectItem>
                    <SelectItem value="dismissed">Dismissed</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Findings</Label>
                <Textarea value={findings} onChange={(e) => setFindings(e.target.value)} placeholder="Investigation findings, evidence reviewed, enforcement taken…" />
              </div>
              <p className="text-[11px] text-muted-foreground">
                Account enforcement (suspend/terminate) is done from the seller management console; this records the investigation trail.
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setActive(null)}>Cancel</Button>
            <Button onClick={update} disabled={busy}>{busy ? "Saving…" : "Save case"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* --------------------------------------------------- product reports queue */

type ProductReportRow = {
  id: string; productId: string; productTitle: string | null; productStatus: string | null;
  storeName: string | null; sellerName: string | null; sellerEmail: string | null; sellerStatus: string | null;
  productReportsCount: number; reporterType: string; reasonType: string; details: string | null;
  status: string; actionTaken: string | null; reviewedAt: string | null; createdAt: string;
};

export function ProductReportsView() {
  const [status, setStatus] = useState("all");
  const list = useApi<{ reports: ProductReportRow[] }>(`/api/admin/product-reports${status !== "all" ? `?status=${status}` : ""}`);
  const [active, setActive] = useState<ProductReportRow | null>(null);
  const [next, setNext] = useState("actioned");
  const [action, setAction] = useState("");
  const [ban, setBan] = useState(true);
  const [busy, setBusy] = useState(false);

  const resolve = async () => {
    if (!active) return;
    setBusy(true);
    try {
      await apiSend(`/api/admin/product-reports/${active.id}`, "PATCH", {
        status: next,
        actionTaken: action.trim() || undefined,
        banProduct: ban,
      });
      toast.success(ban ? "Report resolved and listing banned" : "Report resolved");
      setActive(null);
      setAction("");
      void list.refetch();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    } finally {
      setBusy(false);
    }
  };

  const rows = list.data?.reports ?? [];

  return (
    <div className="space-y-4">
      <PageHeader title="Product Reports" description="Counterfeit and prohibited-product enforcement (mandatory platform responsibility). Confirmed violations: ban the listing and consider seller action." />
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-base"><PackageSearch className="h-4 w-4" /> Enforcement queue</CardTitle>
            <Select value={status} onValueChange={setStatus}>
              <SelectTrigger className="h-8 w-40" aria-label="Status filter"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="submitted">Submitted</SelectItem>
                <SelectItem value="reviewing">Reviewing</SelectItem>
                <SelectItem value="actioned">Actioned</SelectItem>
                <SelectItem value="dismissed">Dismissed</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardHeader>
        <CardContent className="p-4 pt-0 sm:p-6 sm:pt-0">
          {list.error ? (
            <ErrorState message={list.error} onRetry={list.refetch} />
          ) : rows.length === 0 ? (
            <EmptyState title="No product reports" hint="Buyer/seller counterfeit and prohibited-product reports appear here." />
          ) : (
            <div className="overflow-hidden rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Product</TableHead>
                    <TableHead>Store / seller</TableHead>
                    <TableHead>Reason</TableHead>
                    <TableHead>Product status</TableHead>
                    <TableHead>Report status</TableHead>
                    <TableHead className="text-right">Action</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <p className="max-w-48 truncate text-xs font-medium" title={r.productTitle ?? ""}>{r.productTitle ?? "(deleted)"}</p>
                        <p className="text-[11px] text-muted-foreground">{r.productReportsCount} total reports · {fmtDT(r.createdAt)}</p>
                      </TableCell>
                      <TableCell className="text-xs">
                        <p>{r.storeName ?? "—"}</p>
                        <p className="text-muted-foreground">{r.sellerName ?? ""}</p>
                      </TableCell>
                      <TableCell>
                        <Badge variant="outline" className="capitalize">{r.reasonType.replace(/_/g, " ")}</Badge>
                        {r.details ? <p className="mt-0.5 max-w-48 truncate text-[11px] text-muted-foreground" title={r.details}>{r.details}</p> : null}
                      </TableCell>
                      <TableCell>
                        <Badge variant={r.productStatus === "banned" ? "destructive" : "outline"}>{r.productStatus ?? "—"}</Badge>
                      </TableCell>
                      <TableCell>
                        <Badge className={r.status === "actioned" ? TONE_CLASS.teal : TONE_CLASS.amber} variant={r.status === "dismissed" ? "outline" : "default"}>{r.status}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button size="sm" variant="outline" onClick={() => { setActive(r); setNext("actioned"); setAction(""); setBan(r.productStatus !== "banned"); }}>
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

      <Dialog open={!!active} onOpenChange={(o) => !o && setActive(null)}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Ban className="h-4 w-4 text-red-500" /> Product report review</DialogTitle>
          </DialogHeader>
          {active ? (
            <div className="space-y-3">
              <div className="rounded-lg border bg-muted/20 p-3 text-xs">
                <p><span className="font-medium">Product:</span> {active.productTitle ?? "(deleted)"}</p>
                <p><span className="font-medium">Store:</span> {active.storeName ?? "—"} · <span className="font-medium">Seller:</span> {active.sellerName ?? "—"} ({active.sellerStatus ?? "—"})</p>
                <p><span className="font-medium">Reason:</span> {active.reasonType.replace(/_/g, " ")}</p>
                {active.details ? <p className="mt-1.5 whitespace-pre-wrap text-muted-foreground">{active.details}</p> : null}
              </div>
              <div className="space-y-1">
                <Label>Outcome</Label>
                <Select value={next} onValueChange={setNext}>
                  <SelectTrigger aria-label="Outcome"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="reviewing">Still reviewing</SelectItem>
                    <SelectItem value="actioned">Actioned</SelectItem>
                    <SelectItem value="dismissed">Dismissed</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1">
                <Label>Action taken (note)</Label>
                <Textarea value={action} onChange={(e) => setAction(e.target.value)} placeholder="e.g. Counterfeit confirmed — listing removed, seller warned" />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={ban} onChange={(e) => setBan(e.target.checked)} className="h-4 w-4" />
                Ban the listing (removes it from the storefront and marketplace)
              </label>
              <p className="text-[11px] text-muted-foreground">
                Seller suspension/termination is handled from the seller management console with full audit.
              </p>
            </div>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => setActive(null)}>Cancel</Button>
            <Button onClick={resolve} disabled={busy}>{busy ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
