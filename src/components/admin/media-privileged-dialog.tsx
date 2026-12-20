"use client";
// ============================================================================
// MEDIA PRIVILEGED ACTION DIALOG — Phase 2B shared UI gate.
// ----------------------------------------------------------------------------
// The client half of the destructive-operation contract (spec §10): typed
// confirmation + reason + current-password re-verification + a live TOTP
// code. The SERVER re-enforces every part (requirePrivilegedReAuth) — this
// dialog only gathers and sends them; it decides nothing.
// ============================================================================
import { useState } from "react";
import { Loader2, ShieldAlert } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

export function PrivilegedActionDialog({
  open,
  onOpenChange,
  title,
  description,
  expectedToken,
  submitLabel,
  loading,
  onSubmit,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  expectedToken: string;
  submitLabel: string;
  loading: boolean;
  onSubmit: (fields: { confirm: string; reason: string; password: string; code: string }) => void;
}) {
  const [confirmText, setConfirmText] = useState("");
  const [reason, setReason] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const match = confirmText.trim() === expectedToken;
  const reasonOk = reason.trim().length >= 10;
  const ready = match && reasonOk && password.length > 0 && code.trim().length >= 6;

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="max-w-lg">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <ShieldAlert className="h-4 w-4 text-red-600" /> {title}
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="text-xs font-semibold" htmlFor="pad-confirm">
              Typed confirmation — type exactly <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px]">{expectedToken}</code>
            </label>
            <Input
              id="pad-confirm"
              value={confirmText}
              onChange={(e) => setConfirmText(e.target.value)}
              placeholder={expectedToken}
              autoComplete="off"
              className="min-h-[40px] font-mono"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-semibold" htmlFor="pad-reason">
              Reason (10–500 characters — recorded permanently in the audit ledger)
            </label>
            <Textarea
              id="pad-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Why this destructive operation is needed…"
              rows={3}
              className="text-sm"
            />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label className="text-xs font-semibold" htmlFor="pad-password">
                Current password
              </label>
              <Input
                id="pad-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                className="min-h-[40px]"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-semibold" htmlFor="pad-code">
                Authenticator code
              </label>
              <Input
                id="pad-code"
                inputMode="numeric"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/[^\d]/g, "").slice(0, 8))}
                placeholder="6 digits"
                autoComplete="one-time-code"
                className="min-h-[40px] font-mono"
              />
            </div>
          </div>
          <p className="text-[11px] leading-snug text-muted-foreground">
            The server verifies your password, burns this authenticator step (it can never be reused), and records the reason. Re-verify each destructive action — credentials are never cached.
          </p>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={loading}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={!ready || loading}
            onClick={(e) => {
              e.preventDefault();
              if (ready) {
                onSubmit({ confirm: expectedToken, reason: reason.trim(), password, code: code.trim() });
                setConfirmText("");
                setReason("");
                setPassword("");
                setCode("");
              }
            }}
            className={cn("bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600")}
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : submitLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
