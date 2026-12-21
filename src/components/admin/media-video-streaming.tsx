"use client";

// ============================================================================
// src/components/admin/media-video-streaming.tsx — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The admin "Video & Streaming" tab (spec §16): honest Bunny Stream posture —
// configuration status (presence-only facts, NEVER the key value), webhook
// verification status, upload/encoding activity from the registry, storage
// usage and duration totals where recorded, the last successful provider
// verification, and a REAL connection test (authenticated probe — creates
// nothing, deletes nothing). No imaginary statistics: zero rows read as zero.
// ============================================================================

import { useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, Clapperboard, Globe, KeyRound, Loader2, Radio, RefreshCw, ShieldAlert, Video, Webhook, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiSend, useApi } from "./use-api";
import { ErrorState, StatusChip, timeAgo } from "./ui-bits";
import type { MediaInfraVideoData } from "@/lib/types/api-contract";

export function MediaVideoStreamingTab({ canOperate }: { canOperate: boolean }) {
  const status = useApi<MediaInfraVideoData>("/api/admin/media-infra/video");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);

  const runTest = async (): Promise<void> => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiSend<{ result: string }>("/api/admin/media-infra/video", "POST", {});
      setTestResult(res.result);
      toast.success("Bunny Stream connection test passed", { description: res.result });
    } catch (e) {
      const message = e instanceof Error ? e.message : "test failed";
      setTestResult(message);
      toast.error("Bunny Stream connection test failed", { description: message });
    } finally {
      setTesting(false);
    }
  };

  const d = status.data;
  if (status.error) return <ErrorState message={status.error} onRetry={() => void status.refetch()} />;
  if (status.loading || !d)
    return (
      <Card className="py-0">
        <CardContent className="p-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Loading video &amp; streaming status…
        </CardContent>
      </Card>
    );

  const configured = d.configured;

  return (
    <div className="space-y-4">
      {/* Provider posture row */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Box label="Provider" value={configured ? "Bunny Stream" : "Unconfigured"} tone={configured ? "emerald" : "gray"} icon={Video} sub={configured ? `library ${d.libraryId}` : d.missing.join(" · ")} />
        <Box label="API credential" value={d.apiKeyPresent ? "Present (hidden)" : "Missing"} tone={d.apiKeyPresent ? "teal" : "gray"} icon={KeyRound} sub="dedicated library key — never the account key" />
        <Box label="Webhook secret" value={d.webhookSecretPresent ? "Configured" : "Not set"} tone={d.webhookSecretPresent ? "teal" : "amber"} icon={Webhook} sub={d.webhookSecretPresent ? "events verified + idempotent" : "events rejected until set"} />
        <Box label="Last verification" value={d.lastVerification ? timeAgo(d.lastVerification) : "Never"} tone={d.lastVerification ? "emerald" : "gray"} icon={CheckCircle2} sub="provider-confirmed ready state" />
      </div>

      {/* Connection test */}
      <SectionCard icon={Radio} title="Connection Test" description="Authenticated provider probe (GET a random GUID — 404 proves the credential works; creates and deletes nothing)">
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" onClick={() => void runTest()} disabled={!canOperate || !configured || testing} className="min-h-[36px]">
              {testing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
              {canOperate ? (configured ? "Test Bunny Stream credentials" : "Provider unconfigured") : "Test (needs media.infra cap)"}
            </Button>
            {testResult ? (
              <Badge variant="outline" className="text-[10px]">{testResult}</Badge>
            ) : null}
          </div>
          {!configured ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
              Bunny Stream is implemented but unconfigured — the code paths are tested with mocks; NO transcoding or playback claim is made until real credentials verify here.
            </p>
          ) : null}
        </div>
      </SectionCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Registry totals */}
        <SectionCard icon={Clapperboard} title="Video Registry" description="MediaVideo rows — the registry's provider-truth record">
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <Row label="Videos" value={String(d.totals.videos)} />
            <Row label="Ready" value={String(d.totals.ready)} />
            <Row label="Processing / awaiting" value={`${d.totals.processing} / ${d.totals.uploadedAwaiting}`} />
            <Row label="Failed" value={String(d.totals.failed)} />
            <Row label="Total duration" value={d.totals.totalSeconds != null ? `${Math.floor(d.totals.totalSeconds / 60)}m ${Math.round(d.totals.totalSeconds % 60)}s` : "—"} />
            <Row label="Total recorded size" value={d.totals.totalBytesBytes ? `${(d.totals.totalBytesBytes / 1024 / 1024).toFixed(1)} MB` : "—"} />
          </dl>
        </SectionCard>

        {/* Policy + webhook ledger */}
        <SectionCard icon={ShieldAlert} title="Policy & Webhook Ledger" description="Validated settings + idempotency record">
          <div className="space-y-2.5">
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <Row label="Upload ceiling" value={`${d.policy.maxSizeMb} MB · ≤ ${d.policy.maxDurationSeconds}s`} />
              <Row label="Formats / per product" value={`${d.policy.allowedFormats.join("/").toUpperCase()} · ${d.policy.perProductLimit}`} />
              <Row label="Encoding ladder" value="360p / 480p / 720p / 1080p (standard)" />
              <Row label="Webhook endpoint" value={d.webhookUrl} />
              <Row label="Events processed / duplicate" value={`${d.webhookEvents.processed} / ${d.webhookEvents.duplicate}`} />
              <Row label="Events rejected" value={String(d.webhookEvents.rejected)} />
            </dl>
            <p className="text-[11px] leading-snug text-muted-foreground">
              Rejected events are ledgered (no payloads retained). Every accepted event re-fetches provider truth before any state transition.
            </p>
          </div>
        </SectionCard>
      </div>

      {/* Recent videos */}
      <SectionCard icon={Globe} title="Recent Uploads" description="Latest registered videos with provider-synced status">
        {d.recent.length === 0 ? (
          <p className="text-xs text-muted-foreground">No videos registered yet — the count is zero, not unknown.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-[11px]">Status</TableHead>
                <TableHead className="text-[11px]">Encode</TableHead>
                <TableHead className="text-[11px]">Duration</TableHead>
                <TableHead className="text-[11px]">Failure</TableHead>
                <TableHead className="text-[11px]">Registered</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {d.recent.map((v) => (
                <TableRow key={v.id}>
                  <TableCell className="py-1.5 text-xs font-medium">{v.status}</TableCell>
                  <TableCell className="py-1.5 text-xs tabular-nums">{v.encodeProgress != null ? `${v.encodeProgress}%` : "—"}</TableCell>
                  <TableCell className="py-1.5 text-xs tabular-nums">{v.durationSeconds != null ? `${v.durationSeconds}s` : "—"}</TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground">{v.failureCategory ?? "—"}</TableCell>
                  <TableCell className="py-1.5 text-xs text-muted-foreground">{timeAgo(v.createdAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </SectionCard>

      {/* Notes */}
      <SectionCard icon={XCircle} title="Posture Notes" description="What this deployment actually has — no decorative statuses">
        <div className="space-y-1.5">
          {d.notes.map((n) => (
            <p key={n} className="text-[11px] leading-snug text-muted-foreground">• {n}</p>
          ))}
        </div>
      </SectionCard>
    </div>
  );
}

/* ------------------------------------------------------------- SectionCard */

function SectionCard({
  icon: Icon,
  title,
  description,
  children,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <div className="flex items-center gap-2">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">
            <Icon className="h-4 w-4" />
          </span>
          <div>
            <CardTitle className="text-sm font-bold">{title}</CardTitle>
            {description ? <CardDescription className="text-xs">{description}</CardDescription> : null}
          </div>
        </div>
      </CardHeader>
      <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">{children}</CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------ local helpers */

function Box({ label, value, sub, icon: Icon, tone }: { label: string; value: string; sub: string; icon: React.ComponentType<{ className?: string }>; tone: "emerald" | "teal" | "amber" | "gray" }) {
  const toneCls = tone === "emerald" ? "text-emerald-600 dark:text-emerald-400" : tone === "teal" ? "text-teal-600 dark:text-teal-300" : tone === "amber" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground";
  return (
    <Card className="py-0">
      <CardContent className="flex items-start gap-3 p-4">
        <span className={`mt-0.5 rounded-lg bg-muted p-1.5 ${toneCls}`}>
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className={`text-sm font-extrabold ${toneCls}`}>{value}</p>
          <p className="mt-0.5 truncate text-[10px] text-muted-foreground" title={sub}>{sub}</p>
        </div>
      </CardContent>
    </Card>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="max-w-[60%] truncate font-medium" title={value}>{value}</dd>
    </div>
  );
}
