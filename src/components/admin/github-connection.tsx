"use client";
// ============================================================================
// GithubConnectionTab — the "GitHub Connection" tab inside the Admin System
// Update Center (2026-12-15). Renders INSIDE the Update Center layout (its
// canvas card stack) — never a separate menu item.
//
// STRUCTURE (feature spec §1):
//   A. CONNECTION OVERVIEW CARD — status, owner/name, branch, auth method,
//      masked PAT (constant "••••••••••••••••" — the token NEVER reaches the
//      browser), last successful test, last configuration update.
//   B. CONNECTION CONFIGURATION CARD — owner/name/branch + password-style PAT
//      field (never pre-filled; empty = keep current; reveal toggle for the
//      newly typed value only), [Test Connection] and [Save & Activate] as
//      SEPARATE actions.
//   C. Connection logs drawer + configuration-change history.
//
// SAFEGUARDS MIRRORED FROM THE SERVER (UI is presentation — every rule is
// enforced server-side in lib/update-center/github-connection.ts):
//   • Save requires a recent successful test of the EXACT same configuration
//     (repo + branch + credential).
//   • Switching the repository requires the TYPED-CONFIRMATION dialog (the
//     admin must re-type the new owner/name) — PUT confirmRepositorySwitch.
//   • A failed test changes nothing; a failed activation preserves the
//     previous connection.
//   • RBAC: every admin role views; only system.github holders
//     (superadmin/ops) test/save — the moderator surface is read-only.
// ============================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  Eye,
  EyeOff,
  Github,
  History as HistoryIcon,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { apiGet, apiSend } from "./use-api";
import { useApp } from "@/lib/app-store";
import { roleHasCap } from "@/lib/admin-caps";
import { cn } from "@/lib/utils";
import { fmtDT } from "./ui-bits";
import type {
  GithubConnectionData,
  GithubConnectionHistoryData,
  GithubConnectionLogRow,
  GithubConnectionLogsData,
  GithubConnectionTestData,
} from "@/lib/types/api-contract";

const CARD = "rounded-[20px] border border-[#DCEAF3] bg-white shadow-[0_4px_16px_rgba(30,42,59,0.06)]";
const SCROLL =
  "[&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-[#C5D5E3] [&::-webkit-scrollbar-track]:bg-transparent";

/* ------------------------------------------------------------- sub-bits */

function StatusPill({ tone, children }: { tone: "green" | "red" | "slate" | "amber"; children: React.ReactNode }) {
  const cls =
    tone === "green"
      ? "bg-[#DCF5E3] text-[#1E9E50]"
      : tone === "red"
        ? "bg-[#FDE3E6] text-[#D23B4E]"
        : tone === "amber"
          ? "bg-[#FFF3D6] text-[#B25E09]"
          : "bg-[#EEF2F7] text-[#5A6B84]";
  return <span className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px] font-bold", cls)}>{children}</span>;
}

function Field({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-[#8A94A6]">{label}</p>
      <p className={cn("mt-0.5 truncate text-[14px] font-bold text-[#10234F]", mono && "font-mono")}>{value}</p>
    </div>
  );
}

function StageRow({ stage }: { stage: GithubConnectionTestData["stages"][number] }) {
  const ok = stage.status === "success";
  return (
    <li className="flex items-start gap-2.5 py-1.5">
      {ok ? (
        <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#1E9E50]" aria-hidden />
      ) : (
        <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#EF4444]" aria-hidden />
      )}
      <div className="min-w-0 flex-1">
        <p className={cn("text-[13px] font-semibold", ok ? "text-[#2A3550]" : "text-[#B32638]")}>{stage.label}</p>
        <p className="text-[11.5px] text-[#8A94A6]">
          {stage.detail}
          {stage.httpStatus != null ? ` · HTTP ${stage.httpStatus}` : ""}
          {stage.durationMs > 0 ? ` · ${stage.durationMs}ms` : ""}
        </p>
      </div>
    </li>
  );
}

/* ---------------------------------------------------------------- main */

export function GithubConnectionTab() {
  const me = useApp((s) => s.me);
  const role = me.loaded && me.admin ? me.admin.role : "";
  const canManage = roleHasCap(role, "system.github");

  const [conn, setConn] = useState<GithubConnectionData | null>(null);
  const [connLoading, setConnLoading] = useState(false);
  const [connError, setConnError] = useState<string | null>(null);

  // Form state (PAT NEVER pre-filled — empty means keep the current token).
  const [owner, setOwner] = useState("");
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [token, setToken] = useState("");
  const [reveal, setReveal] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<GithubConnectionTestData | null>(null);

  const [saving, setSaving] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmTyped, setConfirmTyped] = useState("");

  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState<GithubConnectionLogsData | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logType, setLogType] = useState<string>("all");
  const [logStatus, setLogStatus] = useState<string>("all");

  const [history, setHistory] = useState<GithubConnectionHistoryData | null>(null);

  const loadConnection = useCallback(async () => {
    setConnLoading(true);
    setConnError(null);
    try {
      const json = await apiGet<GithubConnectionData>("/api/admin/github/connection");
      const data = json.data;
      setConn(data);
      setOwner(data.repoOwner);
      setName(data.repoName);
      setBranch(data.branch);
    } catch (e) {
      setConnError(e instanceof Error ? e.message : String(e));
    } finally {
      setConnLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    if (!canManage) return; // moderator: endpoint is capability-gated
    try {
      const json = await apiGet<GithubConnectionHistoryData>("/api/admin/github/connection/history");
      setHistory(json.data);
    } catch {
      setHistory({ entries: [] });
    }
  }, [canManage]);

  useEffect(() => {
    void loadConnection();
    void loadHistory();
  }, [loadConnection, loadHistory]);

  /* ------------------------------------------------------------ actions */

  const runTest = async () => {
    if (testing || !canManage) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiSend<GithubConnectionTestData>("/api/admin/github/connection/test", "POST", {
        repoOwner: owner.trim(),
        repoName: name.trim(),
        branch: branch.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
      });
      setTestResult(res);
      if (res.ok) {
        toast.success("Connected successfully", {
          description: `${res.latestShortSha ? `Latest commit ${res.latestShortSha} · ` : ""}${res.durationMs}ms — tested configuration is ready to activate.`,
        });
      } else {
        toast.error("Connection test failed", { description: res.resultText });
      }
    } catch (e) {
      toast.error("Test failed", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setTesting(false);
    }
  };

  const saveActivate = async (confirmRepositorySwitch = false) => {
    if (saving) return;
    setSaving(true);
    try {
      const res = await apiSend<{ activated: { repoOwner: string; repoName: string; branch: string } }>("/api/admin/github/connection", "PUT", {
        repoOwner: owner.trim(),
        repoName: name.trim(),
        branch: branch.trim(),
        ...(token.trim() ? { token: token.trim() } : {}),
        ...(confirmRepositorySwitch ? { confirmRepositorySwitch: true } : {}),
      });
      toast.success("Connection activated", {
        description: `The Update Center now uses ${res.activated.repoOwner}/${res.activated.repoName} (${res.activated.branch}). Nothing deploys automatically — deployments stay a separate approval.`,
      });
      setToken("");
      setTestResult(null);
      setConfirmOpen(false);
      setConfirmTyped("");
      await loadConnection();
      await loadHistory();
    } catch (e) {
      toast.error("Could not activate", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  const onSaveClick = () => {
    // Repository switch → the typed-confirmation dialog first (owner
    // safeguard: explicit admin confirmation before switching repositories).
    const repoChanged = conn && (conn.repoOwner !== owner.trim() || conn.repoName !== name.trim());
    if (repoChanged) {
      setConfirmTyped("");
      setConfirmOpen(true);
      return;
    }
    void saveActivate(false);
  };

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const params = new URLSearchParams();
      if (logType !== "all") params.set("type", logType);
      if (logStatus !== "all") params.set("status", logStatus);
      params.set("limit", "200");
      const json = await apiGet<GithubConnectionLogsData>(`/api/admin/github/connection/logs?${params.toString()}`);
      setLogs(json.data);
    } catch (e) {
      toast.error("Could not load logs", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setLogsLoading(false);
    }
  }, [logType, logStatus]);

  useEffect(() => {
    if (logsOpen) void loadLogs();
  }, [logsOpen, loadLogs]);

  /* ---------------------------------------------------------- derived UI */

  const statusPill = useMemo(() => {
    if (!conn) return null;
    if (conn.status === "connected") {
      return (
        <StatusPill tone="green">
          <span className="relative flex h-2 w-2" aria-hidden>
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[#22C55E] opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-[#22C55E]" />
          </span>
          Connected
        </StatusPill>
      );
    }
    if (conn.status === "error") {
      return (
        <StatusPill tone="red">
          <XCircle className="h-3.5 w-3.5" aria-hidden /> Error — last test failed
        </StatusPill>
      );
    }
    return <StatusPill tone="slate">Not tested yet</StatusPill>;
  }, [conn]);

  const repoChanged = conn != null && (conn.repoOwner !== owner.trim() || conn.repoName !== name.trim());
  const branchChanged = conn != null && conn.branch !== branch.trim();
  const tokenEntered = token.trim().length > 0;
  const confirmTarget = `${owner.trim()}/${name.trim()}`;

  const copyLogs = async () => {
    if (!logs) return;
    const text = logs.rows
      .map((r) => `${r.createdAt}\t${r.activityType}\t${r.status}\t${r.operation}\t${r.repoOwner}/${r.repoName}:${r.branch}\t${r.errorText ?? ""}`)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Connection log copied");
    } catch {
      toast.error("Copy failed — select the rows and copy manually");
    }
  };

  /* ------------------------------------------------------------- render */

  return (
    <div className="space-y-5">
      {/* ==================== A. CONNECTION OVERVIEW ==================== */}
      <section className={cn(CARD, "p-5 sm:p-6")} aria-label="GitHub connection overview">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3.5">
            <div aria-hidden className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[14px] bg-[#0F2440]">
              <Github className="h-6 w-6 text-white" aria-hidden />
            </div>
            <div className="min-w-0">
              <h2 className="text-[19px] font-extrabold tracking-tight text-[#10234F]">GitHub Connection</h2>
              <p className="mt-0.5 text-[12.5px] text-[#6B7A94]">
                The deployment pipeline&apos;s repository, branch and credential — managed here, no .env edits.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {statusPill}
            <Button
              variant="outline"
              size="sm"
              className="h-9 rounded-full border-[#DCEAF3] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] hover:bg-[#F7FAFD]"
              onClick={() => {
                void loadConnection();
                void loadHistory();
              }}
              disabled={connLoading}
            >
              <RefreshCw className={cn("h-3.5 w-3.5", connLoading && "animate-spin")} aria-hidden /> Refresh
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-9 rounded-full border-[#DCEAF3] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] hover:bg-[#F7FAFD]"
              onClick={() => setLogsOpen(true)}
            >
              <HistoryIcon className="h-3.5 w-3.5" aria-hidden /> View Connection Logs
            </Button>
          </div>
        </div>

        {connError ? (
          <div className="mt-4 flex items-center gap-2 rounded-2xl border border-[#F5C6C6] bg-[#FDEBEB] px-4 py-3 text-[13px] text-[#7A2E2E]" role="alert">
            <AlertTriangle className="h-4 w-4" aria-hidden /> {connError}
          </div>
        ) : null}

        <div className="mt-5 grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2 xl:grid-cols-3">
          <Field label="Repository" value={`${conn?.repoOwner ?? "—"}/${conn?.repoName ?? "—"}`} mono />
          <Field label="Production branch" value={conn?.branch ?? "—"} mono />
          <Field label="Authentication" value={conn?.authMethod === "personal_access_token" ? "Personal Access Token" : "Public repository (no token)"} />
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#8A94A6]">Personal Access Token</p>
            <p className="mt-0.5 font-mono text-[14px] font-bold tracking-[0.14em] text-[#10234F]">
              {conn?.authMethod === "personal_access_token" ? "••••••••••••••••" : "—"}
            </p>
            <p className="mt-0.5 flex items-center gap-1 text-[10.5px] text-[#8A94A6]">
              <ShieldCheck className="h-3 w-3 shrink-0 text-[#0D9488]" aria-hidden />
              Stored encrypted — never displayed or returned by the API
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#8A94A6]">Last successful test</p>
            <p className="mt-0.5 truncate text-[14px] font-bold text-[#10234F]">
              {conn?.lastTest?.ok
                ? `${fmtDT(conn.lastTest.at)}${conn.lastTest.latestSha ? ` · ${conn.lastTest.latestSha.slice(0, 7)}` : ""}`
                : conn?.lastTest
                  ? "Last test FAILED"
                  : "Never tested"}
            </p>
          </div>
          <div className="min-w-0">
            <p className="text-[11px] font-semibold uppercase tracking-wider text-[#8A94A6]">Last configuration update</p>
            <p className="mt-0.5 truncate text-[14px] font-bold text-[#10234F]">
              {conn?.lastConfigUpdate ? `${fmtDT(conn.lastConfigUpdate.at)} · by ${conn.lastConfigUpdate.by}` : "Managed by server environment"}
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-[#EEF3F8] pt-4">
          <span className="rounded-full bg-[#EEF2F7] px-2.5 py-1 text-[11px] font-bold text-[#5A6B84]">
            Configuration source: {conn?.source === "database" ? "Database (admin-managed)" : conn?.source === "environment" ? "Server environment" : "—"}
          </span>
          {conn?.deploymentActive ? (
            <span className="rounded-full bg-[#FFF3D6] px-2.5 py-1 text-[11px] font-bold text-[#B25E09]">
              Deployment in progress — configuration changes are blocked
            </span>
          ) : null}
          {!canManage ? (
            <span className="rounded-full bg-[#EEF2F7] px-2.5 py-1 text-[11px] font-bold text-[#5A6B84]">
              Read-only — an administrator (superadmin/ops) manages this connection
            </span>
          ) : null}
        </div>
      </section>

      {/* ============ B. CONNECTION CONFIGURATION ============ */}
      <section className={cn(CARD, "p-5 sm:p-6")} aria-label="GitHub connection configuration">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <KeyRound className="h-5 w-5 shrink-0 text-[#0D9488]" aria-hidden />
            <h2 className="text-[17px] font-extrabold tracking-tight text-[#10234F]">Connection configuration</h2>
          </div>
          <p className="text-[12px] text-[#8A94A6]">Test first, activate after — the working connection stays in force until then.</p>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1.5">
            <Label htmlFor="gh-owner" className="text-xs font-semibold text-[#5A6B84]">Repository owner</Label>
            <Input
              id="gh-owner"
              value={owner}
              onChange={(e) => setOwner(e.target.value.trim())}
              disabled={!canManage || testing || saving}
              placeholder="e.g. povemy"
              className="h-10 rounded-xl"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gh-name" className="text-xs font-semibold text-[#5A6B84]">Repository name</Label>
            <Input
              id="gh-name"
              value={name}
              onChange={(e) => setName(e.target.value.trim())}
              disabled={!canManage || testing || saving}
              placeholder="e.g. nmf999"
              className="h-10 rounded-xl"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gh-branch" className="text-xs font-semibold text-[#5A6B84]">Production branch</Label>
            <Input
              id="gh-branch"
              value={branch}
              onChange={(e) => setBranch(e.target.value.trim())}
              disabled={!canManage || testing || saving}
              placeholder="main"
              className="h-10 rounded-xl"
              autoComplete="off"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="gh-token" className="text-xs font-semibold text-[#5A6B84]">
              Personal Access Token {repoChanged || tokenEntered ? "" : "(optional)"}
            </Label>
            <div className="relative">
              <Input
                id="gh-token"
                type={reveal ? "text" : "password"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                disabled={!canManage || testing || saving}
                placeholder="Leave empty to keep the current token"
                className="h-10 rounded-xl pr-10"
                autoComplete="new-password"
              />
              <button
                type="button"
                onClick={() => setReveal((v) => !v)}
                aria-label={reveal ? "Hide the newly entered token" : "Reveal the newly entered token"}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#8A94A6] transition-colors hover:text-[#2A3550]"
                disabled={!canManage}
              >
                {reveal ? <EyeOff className="h-4 w-4" aria-hidden /> : <Eye className="h-4 w-4" aria-hidden />}
              </button>
            </div>
            <p className="text-[10.5px] text-[#8A94A6]">
              Minimum permissions: Contents → Read, Metadata → Read (fine-grained). Never pre-filled or displayed after saving.
            </p>
          </div>
        </div>

        <div className="mt-5 flex flex-wrap items-center gap-3">
          <Button
            variant="outline"
            className="h-11 rounded-full border-[#9AE3D8] bg-[#EAF9F6] px-6 text-[13.5px] font-bold text-[#0D9488] hover:bg-[#DDF5EF] disabled:opacity-50"
            onClick={() => void runTest()}
            disabled={!canManage || testing || saving || !owner.trim() || !name.trim() || !branch.trim()}
          >
            {testing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <ShieldCheck className="h-4 w-4" aria-hidden />}
            {testing ? "Testing…" : "Test Connection"}
          </Button>
          <Button
            className="h-11 rounded-full bg-gradient-to-r from-[#00C4B4] to-[#0891B2] px-6 text-[13.5px] font-bold text-white hover:opacity-90 disabled:opacity-50"
            onClick={onSaveClick}
            disabled={!canManage || testing || saving || conn?.deploymentActive || !owner.trim() || !name.trim() || !branch.trim()}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <ArrowRight className="h-4 w-4" aria-hidden />}
            Save &amp; Activate Connection
          </Button>
          {conn?.deploymentActive ? (
            <span className="text-[12px] font-semibold text-[#B25E09]">Blocked while a deployment is running.</span>
          ) : null}
        </div>

        {/* pending-change hint */}
        {canManage && (repoChanged || branchChanged || tokenEntered) ? (
          <div className="mt-4 flex items-start gap-2 rounded-2xl border border-[#D9E8F2] bg-[#F5FAFD] px-4 py-3 text-[12.5px] text-[#2A3550]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F59E0B]" aria-hidden />
            <p>
              Pending change:{" "}
              {repoChanged ? <span className="font-bold">repository {conn!.repoOwner}/{conn!.repoName} → {confirmTarget}</span> : null}
              {repoChanged && branchChanged ? " · " : null}
              {branchChanged ? <span className="font-bold">branch {conn!.branch} → {branch.trim()}</span> : null}
              {(repoChanged || branchChanged) && tokenEntered ? " · " : null}
              {tokenEntered ? <span className="font-bold">token replaced</span> : null}
              {". "}
              Test it, then activate. The current connection stays in force until activation succeeds.
            </p>
          </div>
        ) : null}

        {/* ==================== TEST RESULTS ==================== */}
        {testing ? (
          <div className="mt-5 rounded-2xl border border-[#DCEAF3] bg-[#F7FAFD] p-4" role="status" aria-live="polite">
            <p className="flex items-center gap-2 text-[13.5px] font-bold text-[#10234F]">
              <Loader2 className="h-4 w-4 animate-spin text-[#0D9488]" aria-hidden />
              Testing GitHub connection…
            </p>
          </div>
        ) : null}

        {testResult ? (
          <div className={cn("mt-5 rounded-2xl border p-4", testResult.ok ? "border-[#B7E4CE] bg-[#F2FBF6]" : "border-[#F5C6C6] bg-[#FDF2F3]")}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className={cn("flex items-center gap-2 text-[14px] font-extrabold", testResult.ok ? "text-[#157A3C]" : "text-[#B32638]")}>
                {testResult.ok ? <CheckCircle2 className="h-5 w-5" aria-hidden /> : <XCircle className="h-5 w-5" aria-hidden />}
                {testResult.ok ? "Connected successfully" : testResult.resultText}
              </p>
              <p className="font-mono text-[11px] text-[#8A94A6]">ref {testResult.refId}</p>
            </div>
            {testResult.ok ? (
              <p className="mt-1.5 text-[12.5px] text-[#2A3550]">
                Latest commit <span className="font-mono font-bold">{testResult.latestShortSha}</span> · tested {fmtDT(testResult.testedAt)} ·{" "}
                {testResult.durationMs}ms · token {testResult.tokenProvided ? "provided in form" : "retained (active)"}
              </p>
            ) : (
              <p className="mt-1.5 text-[12.5px] text-[#7A2E2E]">
                {testResult.resultText} — the current active connection was NOT modified.
              </p>
            )}
            <ul className="mt-2.5 divide-y divide-[#EEF3F8]">
              {testResult.stages.map((s) => (
                <StageRow key={s.key} stage={s} />
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      {/* ============ C. CONFIGURATION CHANGE HISTORY ============ */}
      {canManage ? (
        <section className={cn(CARD, "p-5 sm:p-6")} aria-label="GitHub configuration change history">
          <div className="flex items-center gap-2.5">
            <HistoryIcon className="h-5 w-5 shrink-0 text-[#0D9488]" aria-hidden />
            <h2 className="text-[17px] font-extrabold tracking-tight text-[#10234F]">Configuration changes</h2>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-[13px]">
              <thead>
                <tr className="bg-[#EEF3F8] text-[11px] font-bold uppercase tracking-wide text-[#5A6B84]">
                  <th className="rounded-l-lg px-3 py-2.5">When</th>
                  <th className="px-3 py-2.5">Repository</th>
                  <th className="px-3 py-2.5">Branch</th>
                  <th className="px-3 py-2.5">Token</th>
                  <th className="rounded-r-lg px-3 py-2.5">Result</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF2F7]">
                {(history?.entries ?? []).slice(0, 15).map((h) => (
                  <tr key={h.refId} className="bg-white">
                    <td className="whitespace-nowrap px-3 py-2.5 text-[12px] text-[#5A6B84]">
                      {fmtDT(h.at)}
                      {h.by ? <p className="text-[10.5px] text-[#8A94A6]">by {h.by}</p> : null}
                    </td>
                    <td className="px-3 py-2.5">
                      {h.repo ? (
                        <span className="font-mono text-[12.5px] text-[#10234F]">
                          {h.repo.before} {h.repo.changed ? <ArrowRight className="inline h-3 w-3 text-[#F59E0B]" aria-hidden /> : <span className="text-[#8A94A6]">=</span>} {h.repo.after}
                        </span>
                      ) : (
                        <span className="text-[#8A94A6]">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5">
                      {h.branch ? (
                        <span className="font-mono text-[12.5px] text-[#10234F]">
                          {h.branch.before} {h.branch.changed ? <ArrowRight className="inline h-3 w-3 text-[#F59E0B]" aria-hidden /> : <span className="text-[#8A94A6]">=</span>} {h.branch.after}
                        </span>
                      ) : (
                        <span className="text-[#8A94A6]">—</span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-[12.5px]">
                      {h.tokenReplaced === true ? <span className="font-bold text-[#B25E09]">replaced</span> : h.tokenReplaced === false ? <span className="text-[#8A94A6]">retained</span> : "—"}
                    </td>
                    <td className="px-3 py-2.5">
                      <StatusPill tone={h.status === "success" ? "green" : h.status === "warning" ? "amber" : "red"}>{h.status}</StatusPill>
                    </td>
                  </tr>
                ))}
                {(history?.entries.length ?? 0) === 0 ? (
                  <tr>
                    <td colSpan={5} className="p-2">
                      <div className="rounded-xl border border-dashed border-[#C9DCEA] bg-[#F7FAFD] px-4 py-8 text-center text-[12.5px] text-[#5A6B84]">
                        No configuration changes recorded yet — the first Save &amp; Activate will appear here.
                      </div>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* ============ D. REPOSITORY SWITCH CONFIRMATION ============ */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-[#10234F]">
              <AlertTriangle className="h-5 w-5 text-[#F59E0B]" aria-hidden />
              Confirm repository switch
            </DialogTitle>
            <DialogDescription>
              You are switching the production repository the Update Center checks and deploys from. Type{" "}
              <span className="font-mono font-bold text-[#10234F]">{confirmTarget}</span> to confirm — until this succeeds, the
              current connection stays active.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2 rounded-xl bg-[#F5FAFD] px-4 py-3 text-[13px]">
              <span className="font-mono text-[#8A94A6]">{conn ? `${conn.repoOwner}/${conn.repoName}` : "—"}</span>
              <ArrowRight className="h-4 w-4 text-[#F59E0B]" aria-hidden />
              <span className="font-mono font-bold text-[#10234F]">{confirmTarget}</span>
            </div>
            <Input
              value={confirmTyped}
              onChange={(e) => setConfirmTyped(e.target.value)}
              placeholder={confirmTarget}
              className="font-mono"
              aria-label={`Type ${confirmTarget} to confirm the repository switch`}
              autoComplete="off"
            />
            <p className="text-[11.5px] text-[#8A94A6]">
              The new connection must have passed a successful test. Nothing deploys automatically after the switch — deployments stay a
              separate, explicitly approved action.
            </p>
          </div>
          <DialogFooter>
            <Button variant="outline" className="rounded-full" onClick={() => setConfirmOpen(false)} disabled={saving}>
              Cancel
            </Button>
            <Button
              className="rounded-full bg-[#0D9488] font-bold text-white hover:bg-[#0A7A6E] disabled:opacity-50"
              onClick={() => void saveActivate(true)}
              disabled={saving || confirmTyped.trim() !== confirmTarget}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : null}
              Confirm &amp; Activate
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ============ E. CONNECTION LOGS DRAWER ============ */}
      <Sheet open={logsOpen} onOpenChange={setLogsOpen}>
        <SheetContent className="w-full overflow-hidden sm:max-w-[560px]" side="right">
          <SheetHeader>
            <SheetTitle className="flex items-center gap-2 text-[#10234F]">
              <HistoryIcon className="h-5 w-5 text-[#0D9488]" aria-hidden /> Connection logs
            </SheetTitle>
            <SheetDescription>
              Tests, activations and preservation events — newest first. No credential material is ever recorded.
            </SheetDescription>
          </SheetHeader>
          <div className="flex h-[calc(100%-88px)] flex-col gap-3 px-4 pb-4">
            <div className="flex flex-wrap items-center gap-2">
              <Select value={logType} onValueChange={setLogType}>
                <SelectTrigger className="h-9 w-[130px] rounded-full text-[12px]" aria-label="Filter by activity type">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All activities</SelectItem>
                  <SelectItem value="test">Tests</SelectItem>
                  <SelectItem value="config">Config changes</SelectItem>
                  <SelectItem value="api">API ops</SelectItem>
                </SelectContent>
              </Select>
              <Select value={logStatus} onValueChange={setLogStatus}>
                <SelectTrigger className="h-9 w-[120px] rounded-full text-[12px]" aria-label="Filter by status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  <SelectItem value="success">Success</SelectItem>
                  <SelectItem value="warning">Warnings</SelectItem>
                  <SelectItem value="failed">Failures</SelectItem>
                </SelectContent>
              </Select>
              <button
                type="button"
                onClick={() => void loadLogs()}
                disabled={logsLoading}
                className="flex h-9 items-center gap-1.5 rounded-full border border-[#E2E8F0] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] hover:bg-[#F7FAFD] disabled:opacity-50"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", logsLoading && "animate-spin")} aria-hidden /> Refresh
              </button>
              <button
                type="button"
                onClick={() => void copyLogs()}
                disabled={!logs?.rows.length}
                className="flex h-9 items-center gap-1.5 rounded-full border border-[#E2E8F0] bg-white px-3.5 text-[11.5px] font-semibold text-[#5A6B84] hover:bg-[#F7FAFD] disabled:opacity-50"
              >
                <Copy className="h-3.5 w-3.5" aria-hidden /> Copy
              </button>
            </div>

            <div className={cn("flex-1 overflow-y-auto pr-1", SCROLL)}>
              {logsLoading && !logs ? (
                <p className="flex items-center gap-2 px-1 py-4 text-[12.5px] text-[#8A94A6]">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading…
                </p>
              ) : (logs?.rows.length ?? 0) === 0 ? (
                <div className="rounded-xl border border-dashed border-[#C9DCEA] bg-[#F7FAFD] px-4 py-8 text-center text-[12.5px] text-[#5A6B84]">
                  No log entries match the filter.
                </div>
              ) : (
                <ul className="space-y-2">
                  {logs?.rows.map((r: GithubConnectionLogRow) => (
                    <li key={r.id} className="rounded-xl border border-[#E8EFF5] bg-white px-3.5 py-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-[10.5px] text-[#8A94A6]">{fmtDT(r.createdAt)}</span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[10px] font-bold",
                            r.activityType === "test"
                              ? "bg-[#EAF3FB] text-[#2388D8]"
                              : r.activityType === "config"
                                ? "bg-[#F5EDFB] text-[#7C4DA0]"
                                : "bg-[#EEF2F7] text-[#5A6B84]"
                          )}
                        >
                          {r.activityType}
                        </span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[10px] font-bold",
                            r.status === "success" ? "bg-[#DCF5E3] text-[#1E9E50]" : r.status === "warning" ? "bg-[#FFF3D6] text-[#B25E09]" : "bg-[#FDE3E6] text-[#D23B4E]"
                          )}
                        >
                          {r.status}
                        </span>
                        <span className="ml-auto font-mono text-[10px] text-[#B3BECB]">{r.refId.slice(0, 16)}</span>
                      </div>
                      <p className="mt-1 text-[13px] font-semibold text-[#2A3550]">{r.operation}</p>
                      <p className="mt-0.5 text-[11px] text-[#8A94A6]">
                        {r.repoOwner ? `${r.repoOwner}/${r.repoName}:${r.branch ?? "—"}` : ""}
                        {r.httpStatus != null ? ` · HTTP ${r.httpStatus}` : ""}
                        {r.durationMs != null ? ` · ${r.durationMs}ms` : ""}
                        {r.stage ? ` · stage ${r.stage}` : ""}
                      </p>
                      {r.errorText ? <p className="mt-1 rounded-lg bg-[#FDF2F3] px-2.5 py-1.5 text-[11.5px] text-[#B32638]">{r.errorText}</p> : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <p className="text-[10.5px] text-[#8A94A6]">
              {logs ? `${logs.total} entries recorded (retention 90 days) · read-only audit view` : ""}
            </p>
          </div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
