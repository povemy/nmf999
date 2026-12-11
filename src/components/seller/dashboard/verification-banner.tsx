"use client";

// ============================================================================
// EMAIL VERIFICATION BANNER (2026-12-11 dashboard redesign) — the reference
// design's native-system-notification banner: pale mint gradient, teal shield
// tile, one-line supporting copy and a teal "Send code" pill. The WORKFLOW is
// unchanged (POST /api/auth/seller/email-verification/request → 6-digit OTP →
// verify; server-verified state only — never hardcoded); after the code is
// sent the right side swaps to the OTP input inline, and once verified the
// whole banner disappears (honesty rule).
// ============================================================================

import { useState } from "react";
import { toast } from "sonner";
import { BadgeCheck, Send, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiSend } from "../ui-bits";
import type { SellerEvVerifyData } from "@/lib/types/api-contract";

/** /api/auth/seller/email-verification/request result as the banner reads it —
 *  the contract union (SellerEvDoneData | SellerEvSentData) flattened to the
 *  fields the flow gates on (only `alreadyVerified` is acted on). */
type SellerEvRequestView = { sent: boolean; alreadyVerified?: boolean; message?: string };

export function EmailVerificationBanner({ verified, onVerified }: { verified: boolean; onVerified: () => void }) {
  const [code, setCode] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);

  if (verified) return null;

  const sendCode = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await apiSend<SellerEvRequestView>("POST", "/api/auth/seller/email-verification/request", {});
      if (res.alreadyVerified) {
        onVerified();
        return;
      }
      setSent(true);
      setCode("");
      toast.success("Verification code sent", { description: "Check your inbox — the code expires in 10 minutes." });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not send the code");
    } finally {
      setBusy(false);
    }
  };

  const submitCode = async () => {
    const digits = code.replace(/[^0-9]/g, "");
    if (digits.length !== 6) {
      toast.error("Enter the 6-digit code from your email.");
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const res = await apiSend<SellerEvVerifyData>("POST", "/api/auth/seller/email-verification/verify", { code: digits });
      if (res.verified) {
        toast.success(res.alreadyVerified ? "Email already verified" : "Email verified", {
          description: "Your email ownership is confirmed — it shows as verified to the review team.",
        });
        setCode("");
        onVerified();
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Verification failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="flex flex-col gap-4 rounded-[18px] border border-[#BEE8DF] bg-gradient-to-r from-[#E4F8F3] to-[#D8F1EB] px-5 py-4 sm:min-h-[86px] sm:flex-row sm:items-center sm:gap-5 dark:border-teal-900/60 dark:from-teal-950/40 dark:to-teal-950/20"
      aria-labelledby="seller-email-verify-title"
    >
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#1BC2AE] to-[#0FA396] text-white shadow-[0_4px_10px_rgba(20,184,166,0.30)]">
          <ShieldCheck className="h-5 w-5" aria-hidden="true" />
        </span>
        <div className="min-w-0">
          <p id="seller-email-verify-title" className="text-[15px] font-bold leading-tight text-[#17233D] dark:text-teal-50">
            Verify your email address
          </p>
          <p className="mt-0.5 text-xs leading-snug text-slate-500 dark:text-teal-200/70">
            Confirming you control your email helps our team review your store faster. It takes one 6-digit code.
          </p>
        </div>
      </div>

      {sent ? (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:max-w-sm">
          <span aria-hidden="true" className="hidden h-8 w-px shrink-0 bg-[#0FA396]/15 sm:block" />
          <label htmlFor="seller-email-code" className="sr-only">
            6-digit verification code
          </label>
          <Input
            id="seller-email-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="6-digit code"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/[^0-9]/g, "").slice(0, 6))}
            className="min-h-[44px] rounded-full border-[#BEE8DF] bg-white tracking-widest"
          />
          <Button
            onClick={() => void submitCode()}
            disabled={busy || code.length !== 6}
            className="min-h-[44px] shrink-0 rounded-full bg-[#17B3A3] gap-1.5 text-white hover:bg-[#0FA396]"
          >
            {busy ? <BadgeCheck className="h-4 w-4" aria-hidden="true" /> : null}
            {busy ? "Verifying…" : "Verify"}
          </Button>
          <Button
            variant="ghost"
            onClick={() => void sendCode()}
            disabled={busy}
            className="min-h-[44px] shrink-0 rounded-full text-xs text-teal-800 hover:bg-teal-100/60"
          >
            Resend
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-3">
          <span aria-hidden="true" className="hidden h-8 w-px bg-[#0FA396]/15 sm:block" />
          <Button
            onClick={() => void sendCode()}
            disabled={busy}
            className="min-h-[44px] rounded-full bg-[#17B3A3] gap-2 px-5 text-white shadow-[0_4px_10px_rgba(23,179,163,0.30)] hover:bg-[#0FA396]"
          >
            {busy ? "Sending…" : <Send className="h-4 w-4" aria-hidden="true" />}
            Send code
          </Button>
        </div>
      )}
    </section>
  );
}
