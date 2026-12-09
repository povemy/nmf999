"use client";
// ============================================================================
// Shopper — REPORT LISTING (Phase 4-E platform enforcement, PDP affordance).
// Subtle ghost button at the bottom of the PDP buy column opening a small
// dialog (reason select + optional note). Submits through the REAL endpoint
//   POST /api/products/[id]/report { reasonType, details }
// which requires a shopper session, validates the reason and enforces
// one-open-report-per-shopper-per-product — the 409 ALREADY_REPORTED answer is
// surfaced as a friendly info toast (not an error). Guests get the same
// intent-resume flow as "Message seller": sign in first, the stored callback
// re-runs the intended action after auth.
// ============================================================================
import { useEffect, useState } from "react";
import { Flag, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useApp } from "@/lib/app-store";
import { postJson, ApiFail } from "../ui-bits";

const REPORT_REASONS = [
  { value: "counterfeit", label: "Counterfeit or fake" },
  { value: "prohibited", label: "Prohibited item" },
  { value: "misleading_listing", label: "Misleading listing" },
  { value: "scam", label: "Scam or fraud" },
  { value: "other", label: "Something else" },
];

export function PdpReportListing({ productId, productTitle }: { productId: string; productTitle: string }) {
  const me = useApp((s) => s.me);
  const openShopperAuth = useApp((s) => s.openShopperAuth);
  const shopper = me.loaded ? me.shopper : null;

  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("counterfeit");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  // Fresh form each time the dialog opens.
  useEffect(() => {
    if (open) {
      setReason("counterfeit");
      setNote("");
      setBusy(false);
    }
  }, [open]);

  const onReportClick = () => {
    if (!shopper) {
      // Same intent-resume pattern as "Message seller": after sign-in the
      // stored callback opens the report dialog.
      openShopperAuth(() => setOpen(true));
      return;
    }
    setOpen(true);
  };

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await postJson(`/api/products/${encodeURIComponent(productId)}/report`, {
        reasonType: reason,
        details: note.trim() || undefined,
      });
      toast.success("Report submitted", { description: "Thank you — our team will review this listing." });
      setOpen(false);
    } catch (e) {
      if (e instanceof ApiFail) {
        // One open report per shopper per product — not an error.
        if (e.status === 409 || e.code === "ALREADY_REPORTED") {
          toast.info("You already have an open report for this listing");
          setOpen(false);
          return;
        }
        if (e.status === 401) {
          // Session vanished mid-flow (e.g. expired) — resume after re-auth.
          openShopperAuth(() => void submit());
          return;
        }
        toast.error(e.message || "Could not submit the report");
      } else {
        toast.error(e instanceof Error ? e.message : "Could not submit the report");
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {/* deliberately quiet: enforcement affordance, not a conversion action */}
      <div className="flex justify-center">
        <Button
          variant="ghost"
          size="sm"
          onClick={onReportClick}
          className="min-h-[44px] gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          <Flag className="h-3.5 w-3.5" aria-hidden="true" />
          Report listing
        </Button>
      </div>

      <Dialog open={open} onOpenChange={(v) => !busy && setOpen(v)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Flag className="h-4 w-4 text-rose-600" aria-hidden="true" />
              Report this listing
            </DialogTitle>
            <DialogDescription>
              Tell us what&rsquo;s wrong with &ldquo;{productTitle}&rdquo;. Our team reviews every report — sellers are never told who reported them.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label>Reason</Label>
              <Select value={reason} onValueChange={setReason}>
                <SelectTrigger className="min-h-[44px]" aria-label="Report reason">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {REPORT_REASONS.map((r) => (
                    <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="report-note">Details (optional)</Label>
              <Textarea
                id="report-note"
                rows={3}
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Anything that helps our investigators…"
                className="resize-none"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)} disabled={busy} className="min-h-[44px] sm:min-h-0">
              Cancel
            </Button>
            <Button onClick={() => void submit()} disabled={busy} className="min-h-[44px] bg-teal-700 text-white hover:bg-teal-800 sm:min-h-0">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
              {busy ? "Submitting…" : "Submit report"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
