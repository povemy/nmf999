"use client";

// ============================================================================
// src/components/admin/media-image-processing.tsx — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The admin "Image Processing" tab (spec §16): honest pipeline status —
// enabled state, active profiles, output formats, quality settings, worker
// liveness, queue depth, completed/failed/dead jobs, last activity, variant
// aggregates. NO fake metrics: every number is a DB aggregate; the worker
// row reports the REAL health-rail probe result (unreachable stays
// unreachable). Settings are edited through the standard admin Settings page
// (Media Processing group) — validated ranges only, never arbitrary
// executable options (spec §3C).
// ============================================================================

import { useState } from "react";
import { CheckCircle2, Cpu, Gauge, HardDrive, Image as ImageIcon, Layers, Loader2, RefreshCw, Settings2, Wand2, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { apiGet, useApi } from "./use-api";
import { ErrorState, StatusChip, fmtDT, timeAgo } from "./ui-bits";
import type { MediaInfraProcessingData } from "@/lib/types/api-contract";

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export function MediaImageProcessingTab({ canOperate }: { canOperate: boolean }) {
  const status = useApi<MediaInfraProcessingData>("/api/admin/media-infra/processing");
  const [retesting, setRetesting] = useState(false);

  const refresh = async (): Promise<void> => {
    setRetesting(true);
    try {
      await apiGet<MediaInfraProcessingData>("/api/admin/media-infra/processing");
      await status.refetch();
    } finally {
      setRetesting(false);
    }
  };

  const d = status.data;
  const oldestQueuedSeconds = d?.queue.oldestQueuedMs != null ? Math.round(d.queue.oldestQueuedMs / 1000) : null;
  if (status.error) return <ErrorState message={status.error} onRetry={() => void status.refetch()} />;
  if (status.loading || !d)
    return (
      <Card className="py-0">
        <CardContent className="p-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Loading image-processing status…
        </CardContent>
      </Card>
    );

  const dead = d.queue.dead > 0;

  return (
    <div className="space-y-4">
      {/* Pipeline state row */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Kpi label="Pipeline" value={d.enabled ? "Enabled" : "Disabled"} tone={d.enabled ? "emerald" : "plain"} icon={Wand2} sub="master setting media.image_processing.enabled" />
        <Kpi label="Queue depth" value={String(d.queue.queueDepth)} tone={d.queue.queueDepth > 20 ? "amber" : "plain"} icon={Layers} sub={oldestQueuedSeconds != null ? `oldest ${oldestQueuedSeconds}s old` : "no queued jobs"} />
        <Kpi label="Completed jobs" value={String(d.queue.completed)} tone="teal" icon={CheckCircle2} sub={d.queue.lastCompletedAt ? `last ${timeAgo(d.queue.lastCompletedAt)}` : "never"} />
        <Kpi label="Failed / dead" value={`${d.queue.failed} / ${d.queue.dead}`} tone={dead || d.queue.failed > 0 ? "red" : "plain"} icon={XCircle} sub={dead ? "terminal failures present" : "attempts cap 3 with backoff"} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Worker */}
        <SectionCard icon={Cpu} title="Dedicated Image Worker" description="mini-services/image-worker — the only process that executes jobs (concurrency 1 default)">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip status={d.worker.reachable === true ? "active" : d.worker.reachable === false ? "failed" : "inactive"} />
              <span className="text-xs text-muted-foreground">{d.worker.reachable === false ? "health rail unreachable" : "health rail :3006"}</span>
              <Button size="sm" variant="outline" className="ml-auto min-h-[32px]" onClick={() => void refresh()} disabled={retesting}>
                {retesting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Re-probe
              </Button>
            </div>
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <Row label="Worker concurrency" value={`${d.config.concurrency} (default 1 — bounded)`} />
              <Row label="Processing version" value={`v${d.processingVersion}`} />
              <Row label="Heartbeat (running jobs)" value={d.queue.lastHeartbeatAt ? timeAgo(d.queue.lastHeartbeatAt) : "idle"} />
              <Row label="Last completed" value={d.queue.lastCompletedAt ? fmtDT(d.queue.lastCompletedAt) : "never"} />
            </dl>
            <p className="text-[11px] leading-snug text-muted-foreground">
              Uploads never block on the worker: registration records processingStatus &quot;pending&quot; exactly so jobs resume when the worker returns. A crashed worker&apos;s lease expires and the job is reclaimed automatically.
            </p>
          </div>
        </SectionCard>

        {/* Output configuration */}
        <SectionCard icon={Settings2} title="Output Configuration" description="Validated settings (Media Processing group in Settings) — never arbitrary options">
          <div className="space-y-2.5">
            <div className="flex flex-wrap gap-2">
              {(["webp", "avif", "jpeg"] as const).map((f) => (
                <Badge key={f} variant="outline" className={d.config.formats.includes(f) ? "border-teal-300 text-teal-700 dark:border-teal-800 dark:text-teal-300" : "text-muted-foreground line-through"}>
                  {f.toUpperCase()}
                </Badge>
              ))}
              <Badge variant="outline" className="text-[10px]">quality w{d.config.webpQuality} / a{d.config.avifQuality} / j{d.config.jpegQuality}</Badge>
            </div>
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <Row label="Max input dimension" value={`${d.config.maxDimension.toLocaleString("en-MY")} px`} />
              <Row label="Pixel ceiling (bomb guard)" value={`${(d.config.maxPixels / 1_000_000).toFixed(0)} MP`} />
              <Row label="EXIF / location metadata" value="stripped on every variant" />
              <Row label="Originals" value="never modified, never overwritten" />
            </dl>
          </div>
        </SectionCard>
      </div>

      {/* Profiles */}
      <SectionCard icon={ImageIcon} title="Active Profiles" description="Maximum-width rungs — the processor never upscales; rungs at or above the original are skipped">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-[11px]">Profile</TableHead>
              <TableHead className="text-[11px]">Widths (px)</TableHead>
              <TableHead className="text-[11px]">Fit</TableHead>
              <TableHead className="hidden text-[11px] md:table-cell">srcset sizes hint</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {d.profiles.map((p) => (
              <TableRow key={p.key}>
                <TableCell className="py-1.5 text-xs font-medium">{p.label}</TableCell>
                <TableCell className="py-1.5 text-xs tabular-nums">{p.widths.join(" · ")}</TableCell>
                <TableCell className="py-1.5 text-xs">{p.square ? "square (cover)" : "aspect preserved"}</TableCell>
                <TableCell className="hidden py-1.5 text-[11px] text-muted-foreground md:table-cell">{p.sizesHint}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </SectionCard>

      {/* Registry aggregates */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard icon={Gauge} title="Variant Registry" description="Generated derivatives across all storage providers">
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <Row label="Ready variants" value={String(d.variants.ready)} />
            <Row label="Failed variants" value={String(d.variants.failed)} />
            <Row label="Variant bytes" value={fmtBytes(d.variants.totalBytesBytes ?? 0)} />
            <Row label="By format" value={d.variants.byFormat.map((f) => `${f.format} ${f.count}`).join(" · ") || "—"} />
          </dl>
        </SectionCard>
        <SectionCard icon={HardDrive} title="Asset Processing States" description="MediaAsset rows by processing status (images)">
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <Row label="Complete" value={String(d.assets.complete)} />
            <Row label="Pending / queued" value={String(d.assets.pending)} />
            <Row label="Processing" value={String(d.assets.processing)} />
            <Row label="Failed" value={String(d.assets.failed)} />
          </dl>
          {d.assets.failed > 0 ? (
            <p className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
              Failed processing never breaks delivery — every affected original still serves its original URL. Check dead jobs above for terminal failures.
            </p>
          ) : null}
        </SectionCard>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------ local helpers */

function Kpi({ label, value, sub, icon: Icon, tone }: { label: string; value: string; sub: string; icon: React.ComponentType<{ className?: string }>; tone: "emerald" | "teal" | "amber" | "red" | "plain" }) {
  const toneCls =
    tone === "emerald" ? "text-emerald-600 dark:text-emerald-400" : tone === "teal" ? "text-teal-600 dark:text-teal-300" : tone === "amber" ? "text-amber-600 dark:text-amber-400" : tone === "red" ? "text-rose-600 dark:text-rose-400" : "text-foreground";
  return (
    <Card className="py-0">
      <CardContent className="flex items-start gap-3 p-4">
        <span className={`mt-0.5 rounded-lg bg-muted p-1.5 ${toneCls}`}>
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</p>
          <p className={`text-lg font-extrabold tabular-nums ${toneCls}`}>{value}</p>
          <p className="mt-0.5 truncate text-[10px] text-muted-foreground" title={sub}>{sub}</p>
        </div>
      </CardContent>
    </Card>
  );
}

/* ------------------------------------------------------------- SectionCard */

function SectionCard({
  icon: Icon,
  title,
  description,
  children,
  actions,
}: {
  icon: React.ComponentType<{ className?: string }>;
  title: string;
  description?: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <Card className="py-0">
      <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">
              <Icon className="h-4 w-4" />
            </span>
            <div>
              <CardTitle className="text-sm font-bold">{title}</CardTitle>
              {description ? <CardDescription className="text-xs">{description}</CardDescription> : null}
            </div>
          </div>
          {actions}
        </div>
      </CardHeader>
      <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">{children}</CardContent>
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
