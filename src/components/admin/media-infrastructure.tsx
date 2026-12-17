"use client";
// ============================================================================
// MEDIA INFRASTRUCTURE — Phase 0 admin console (authorized 2026-12-17) +
// PHASE 1 Central Media Registry & read-only Media Library (2026-12-17).
// ----------------------------------------------------------------------------
// Three internal pill-tabs (the Update-Center tab pattern — never separate
// menu items):
//   Overview          — honest status board: storage driver + measured
//                       managed-uploads usage (distinct from VPS disk), the
//                       PHASE 1 media-registry aggregates, CDN posture, the
//                       truthful "not implemented" processing matrix, and
//                       observable media activity (campaign uploads from
//                       AdminAuditLog + import image-copy runs).
//   Storage Providers — Local Filesystem (live measurement), Cloudflare R2
//                       (env presence only — the public base URL is the single
//                       non-secret value shown), Bunny.net (NOT INTEGRATED —
//                       future phase, no credentials requested), plus the
//                       cap-gated connection test (read-only HEAD by default;
//                       opt-in 1-byte write probe with loud cleanup).
//   Media Library     — Phase 1 read-only registry browser: KPIs, coverage,
//                       cap-gated backfill/reconcile ops and a filtered,
//                       paginated asset table with a detail view.
//
// Phase boundary: this console REPORTS. The registry ops (backfill/reconcile)
// are the only write surface; no deletion, no migration, no provider
// switching — those need separate authorization.
//
// Design language: the shared admin primitives (ui-bits) — compact,
// operational, no oversized cards or decorative gradients (finint §7 rule).
// ============================================================================
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Cloud,
  CloudOff,
  Database,
  FileStack,
  Gauge,
  HardDrive,
  HardDriveDownload,
  ImageOff,
  Layers,
  Loader2,
  RefreshCw,
  ServerCog,
  ShieldCheck,
  Video,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  CheckRow,
  EmptyState,
  ErrorState,
  HealthDot,
  KpiCard,
  PageHeader,
  StatusChip,
  fmtDT,
  timeAgo,
} from "./ui-bits";
import { apiGet, apiSend, useApi } from "./use-api";
import { useAdminCaps } from "./use-admin-caps";
import { MediaLibraryTab } from "./media-library";
import type {
  MediaInfraOverviewData,
  MediaInfraProviderTestData,
  MediaInfraProviderTestBody,
  MediaInfraProvidersData,
} from "@/lib/types/api-contract";

/* ------------------------------------------------------------------ helpers */

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "Unavailable";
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

function fmtCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
  return n.toLocaleString("en-MY");
}

const PROVIDER_STATUS_LABEL: Record<string, string> = {
  active: "Active",
  inactive: "Inactive",
  dormant_configured: "Configured · Dormant",
  not_configured: "Not Configured",
  not_integrated: "Not Integrated",
};

/* ------------------------------------------------------------------- view */

export function MediaInfrastructureView() {
  const [tab, setTab] = useState<"overview" | "providers" | "library">("overview");
  const caps = useAdminCaps();
  const canTest = caps.can("media.infra");

  const overview = useApi<MediaInfraOverviewData>("/api/admin/media-infra/overview");
  const providers = useApi<MediaInfraProvidersData>("/api/admin/media-infra/providers");

  // Live board — 30 s re-read (HealthView cadence; the measurement itself is
  // cached server-side for 60 s, so this never triggers expensive rescans).
  useEffect(() => {
    const t = setInterval(() => {
      void overview.refetch();
      void providers.refetch();
    }, 30_000);
    return () => clearInterval(t);
  }, []);

  const [refreshing, setRefreshing] = useState(false);
  const onRefresh = async () => {
    setRefreshing(true);
    try {
      // Bypass both server-side caches (measurement TTL + this read), then
      // sync the two live boards with the fresh values.
      await Promise.all([
        apiGet<MediaInfraOverviewData>("/api/admin/media-infra/overview?refresh=1"),
        apiGet<MediaInfraProvidersData>("/api/admin/media-infra/providers?refresh=1"),
      ]);
      await Promise.all([void overview.refetch(), void providers.refetch()]);
      toast.success("Measurements refreshed");
    } catch (e) {
      toast.error("Refresh failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setRefreshing(false);
    }
  };

  const o = overview.data;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Media Infrastructure"
        description="Storage delivery status for NOMOFEE media — measured, not guessed. Phase 1 adds the Central Media Registry and the read-only Media Library; write operations are limited to registry backfill/reconciliation."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={refreshing} className="min-h-[36px]">
              {refreshing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Refresh measurements
            </Button>
          </>
        }
      />

      {/* Pill tabs (Update-Center pattern) */}
      <div className="flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 p-1 dark:border-slate-800 dark:bg-slate-900">
        {(
          [
            { id: "overview", label: "Overview" },
            { id: "providers", label: "Storage Providers" },
            { id: "library", label: "Media Library" },
          ] as const
        ).map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={cn(
              "rounded-full px-3.5 py-1.5 text-xs font-semibold transition-colors",
              tab === t.id
                ? "bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-slate-100"
                : "text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
            )}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "library" ? (
        <MediaLibraryTab canOperate={canTest} />
      ) : overview.error ? (
        <ErrorState message={overview.error} onRetry={() => void overview.refetch()} />
      ) : overview.loading || !o ? (
        <Card className="py-0">
          <CardContent className="p-6 text-sm text-muted-foreground">
            <Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Loading media infrastructure status…
          </CardContent>
        </Card>
      ) : tab === "overview" ? (
        <OverviewTab o={o} />
      ) : (
        <ProvidersTab providers={providers} canTest={canTest} />
      )}
    </div>
  );
}

/* ------------------------------------------------------------- Overview tab */

function SectionCard({
  icon: Icon,
  title,
  description,
  children,
  actions,
}: {
  icon: LucideIcon;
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

function OverviewTab({ o }: { o: MediaInfraOverviewData }) {
  const disk = o.storage.disk;
  const uploadsPct = disk.totalBytes && disk.totalBytes > 0 ? (o.storage.uploads.bytes / disk.totalBytes) * 100 : null;

  return (
    <div className="space-y-4">
      {/* KPI row */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard
          label="Active Storage"
          value={o.storage.mode === "local" ? "Local FS" : "Cloudflare R2"}
          sub={o.storage.mode === "local" ? "public/uploads on this host" : "R2 object storage"}
          icon={HardDrive}
          tone="teal"
        />
        <KpiCard
          label="Managed Uploads"
          value={fmtCount(o.storage.uploads.files)}
          sub={`${fmtBytes(o.storage.uploads.bytes)} in uploads dir${o.storage.uploads.truncated ? " (walk truncated)" : ""}`}
          icon={FileStack}
        />
        <KpiCard
          label="VPS Disk Free"
          value={disk.freeBytes !== null ? fmtBytes(disk.freeBytes) : "Unavailable"}
          sub={disk.totalBytes !== null ? `of ${fmtBytes(disk.totalBytes)} total` : disk.note ?? "statfs unavailable"}
          icon={ServerCog}
        />
        <KpiCard
          label="CDN Delivery"
          value={o.cdn.active ? "Active" : "None"}
          sub={o.cdn.active ? o.cdn.deliveryOrigin : "same-origin /uploads/**"}
          icon={o.cdn.active ? Cloud : CloudOff}
          tone={o.cdn.active ? "emerald" : "plain"}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* STORAGE */}
        <SectionCard icon={HardDrive} title="Storage" description="Managed upload-directory usage — distinct from VPS filesystem usage" >
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <HealthDot ok={o.storage.uploads.accessible} label="Uploads directory accessible" />
              <span className="text-xs text-muted-foreground">
                measured {timeAgo(o.storage.uploads.measuredAt)}
              </span>
            </div>
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Driver</dt>
                <dd className="font-medium">{o.storage.modeDetail}</dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Uploads directory</dt>
                <dd className="max-w-[200px] truncate font-medium" title={o.storage.uploads.root}>
                  {o.storage.uploads.root}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Managed files / bytes</dt>
                <dd className="font-medium tabular-nums">
                  {fmtCount(o.storage.uploads.files)} / {fmtBytes(o.storage.uploads.bytes)}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Share of VPS disk</dt>
                <dd className="font-medium tabular-nums">
                  {uploadsPct !== null ? `${uploadsPct.toFixed(uploadsPct < 0.1 ? 3 : 1)}%` : "Unavailable"}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">VPS disk used / total</dt>
                <dd className="font-medium tabular-nums">
                  {disk.usedBytes !== null ? `${fmtBytes(disk.usedBytes)} / ${fmtBytes(disk.totalBytes)}` : "Unavailable"}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Last storage activity</dt>
                <dd className="font-medium">
                  {o.activity.lastStorageActivityAt ? timeAgo(o.activity.lastStorageActivityAt) : "No recorded activity"}
                </dd>
              </div>
            </dl>
            {o.storage.uploads.accessError || o.storage.uploads.walkError ? (
              <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
                {o.storage.uploads.accessError ?? o.storage.uploads.walkError}
              </p>
            ) : null}
            {o.storage.uploads.statErrors > 0 ? (
              <p className="text-[11px] text-muted-foreground">{o.storage.uploads.statErrors} file(s) could not be stat-ed during measurement.</p>
            ) : null}
          </div>
        </SectionCard>

        {/* MEDIA REGISTRY (Phase 1) */}
        <SectionCard icon={Database} title="Media Registry" description="Central registry of managed uploaded files — distinct from VPS disk and from the wider platform media outside the registry">
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              {[
                { label: "Registered assets", value: fmtCount(o.registry.totalAssets) },
                { label: "Registered storage", value: o.registry.totalRegisteredBytes !== null ? fmtBytes(o.registry.totalRegisteredBytes) : "—" },
                { label: "Referenced", value: fmtCount(o.registry.referencedAssets) },
                { label: "Missing files", value: fmtCount(o.registry.missingAssets) },
              ].map((cell) => (
                <div key={cell.label} className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <p className="text-muted-foreground">{cell.label}</p>
                  <p className="mt-0.5 text-base font-extrabold tabular-nums">{cell.value}</p>
                </div>
              ))}
            </div>
            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Unreferenced (scanned)</dt>
                <dd className="font-medium tabular-nums">{fmtCount(o.registry.unreferencedScanned)} <span className="text-[10px] font-normal text-muted-foreground">(not proof of deletable)</span></dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Unknown scan status</dt>
                <dd className="font-medium tabular-nums">{fmtCount(o.registry.unknownScanStatus)}</dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Last backfill</dt>
                <dd className="font-medium">{o.registry.lastBackfillAt ? timeAgo(o.registry.lastBackfillAt) : "never"}</dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Last reconciliation</dt>
                <dd className="font-medium">{o.registry.lastReconcileAt ? timeAgo(o.registry.lastReconcileAt) : "never"}</dd>
              </div>
            </dl>
            {o.registry.totalAssets === 0 ? (
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
                Registry coverage is currently empty — run the Media Library tab&apos;s backfill + reconciliation to register existing managed
                files and discover references. Registered storage is managed-uploads usage only: external URLs, repository static assets and
                Base64 media in Postgres are tracked outside the registry by design.
              </p>
            ) : null}
          </div>
        </SectionCard>

        {/* CDN */}
        <SectionCard icon={o.cdn.active ? Cloud : CloudOff} title="CDN & Delivery" description="Edge delivery posture — clearly marked when no CDN is active">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip status={o.cdn.active ? "active" : "inactive"} />
              {!o.cdn.active ? (
                <span className="text-xs font-medium text-muted-foreground">No CDN is active — media is served from the application host</span>
              ) : null}
            </div>
            <dl className="space-y-2 text-xs">
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Delivery origin</dt>
                <dd className="max-w-[220px] truncate font-medium" title={o.cdn.deliveryOrigin}>
                  {o.cdn.deliveryOrigin}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">R2 legacy redirect layer</dt>
                <dd className="font-medium">
                  {o.cdn.redirectLayer.implemented ? "Implemented" : "Missing"} · {o.cdn.redirectLayer.active ? "Active" : "Dormant"}
                  {o.cdn.redirectLayer.target ? ` → ${o.cdn.redirectLayer.target}` : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Browser caching</dt>
                <dd className="font-medium">{o.cdn.browserCaching}</dd>
              </div>
            </dl>
            <p className="text-[11px] leading-snug text-muted-foreground">
              The R2 custom-domain redirect activates with the STORAGE_MODE=r2 deploy-day flip — no runtime switch exists in Phase 0.
            </p>
          </div>
        </SectionCard>

        {/* MEDIA PROCESSING — honest matrix */}
        <SectionCard icon={Layers} title="Media Processing" description="Capabilities as they actually exist — not aspiration">
          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            {[
              { icon: ImageOff, label: "Image optimization", value: "Not implemented" },
              { icon: Video, label: "Video processing", value: "Not implemented" },
              { icon: Gauge, label: "Background media jobs", value: "Not implemented" },
              { icon: Layers, label: "Media processing queue", value: "Not configured" },
            ].map((row) => (
              <div key={row.label} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <span className="flex items-center gap-2 text-muted-foreground">
                  <row.icon className="h-3.5 w-3.5" />
                  {row.label}
                </span>
                <Badge variant="outline" className="border-slate-300 bg-slate-100 text-[10px] font-bold tracking-wider text-slate-500 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-400">
                  {row.value.toUpperCase()}
                </Badge>
              </div>
            ))}
          </div>
          <p className="mt-2.5 text-[11px] leading-snug text-muted-foreground">
            No compression, thumbnails, transcoding, or streaming exists anywhere in the media flow today. These are future authorized phases — nothing here is operational.
          </p>
        </SectionCard>

        {/* MEDIA ACTIVITY */}
        <SectionCard icon={ShieldCheck} title="Media Activity" description="Observable events from AdminAuditLog + import jobs — no invented history">
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 text-xs">
              <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <p className="text-muted-foreground">Campaign uploads (all time)</p>
                <p className="mt-0.5 text-lg font-extrabold tabular-nums">{fmtCount(o.activity.uploads.total)}</p>
              </div>
              <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <p className="text-muted-foreground">Import runs tracked</p>
                <p className="mt-0.5 text-lg font-extrabold tabular-nums">{fmtCount(o.activity.imports.recent.length)}</p>
              </div>
            </div>

            {o.activity.uploads.recent.length === 0 ? (
              <p className="text-xs text-muted-foreground">No campaign uploads recorded in the audit log.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-[11px]">When</TableHead>
                    <TableHead className="text-[11px]">Admin</TableHead>
                    <TableHead className="text-[11px]">Bytes</TableHead>
                    <TableHead className="text-[11px]">MIME</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {o.activity.uploads.recent.slice(0, 5).map((u) => (
                    <TableRow key={u.at + (u.name ?? "")}>
                      <TableCell className="py-2 text-xs">{timeAgo(u.at)}</TableCell>
                      <TableCell className="max-w-[160px] truncate py-2 text-xs">{u.adminEmail}</TableCell>
                      <TableCell className="py-2 text-xs tabular-nums">{fmtBytes(u.bytes)}</TableCell>
                      <TableCell className="py-2 text-xs">{u.mime ?? "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}

            {o.activity.imports.recent.length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Import image-copy runs</p>
                {o.activity.imports.recent.slice(0, 4).map((j) => (
                  <div key={j.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/70 px-3 py-1.5 text-xs dark:border-slate-800">
                    <span className="flex items-center gap-2">
                      <StatusChip status={j.status} />
                      <span className="text-muted-foreground">{timeAgo(j.createdAt)}</span>
                    </span>
                    <span className="text-muted-foreground">
                      {j.imagesCopied !== null ? `${j.imagesCopied} image(s) copied` : "no image data"}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            <p className="text-[11px] leading-snug text-muted-foreground">
              Storage failure observability: only import-job failures are recorded today — failed campaign uploads are not audited, so they cannot be shown.
            </p>
          </div>
        </SectionCard>
      </div>
    </div>
  );
}

/* --------------------------------------------------------- Providers tab */

function ProvidersTab({
  providers,
  canTest,
}: {
  providers: ReturnType<typeof useApi<MediaInfraProvidersData>>;
  canTest: boolean;
}) {
  const p = providers.data;
  const [write, setWrite] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<MediaInfraProviderTestData | null>(null);

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const body: MediaInfraProviderTestBody = { provider: "r2", write };
      const result = await apiSend<MediaInfraProviderTestData>("/api/admin/media-infra/providers/test", "POST", body);
      setTestResult(result);
      if (result.result.startsWith("OK")) {
        toast.success("R2 connection test passed", { description: `result: ${result.result}` });
      } else {
        toast.error("R2 connection test failed", { description: `result: ${result.result}` });
      }
    } catch (e) {
      toast.error("Connection test failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setTesting(false);
    }
  };

  if (providers.error) return <ErrorState message={providers.error} onRetry={() => void providers.refetch()} />;
  if (providers.loading || !p)
    return (
      <Card className="py-0">
        <CardContent className="p-6 text-sm text-muted-foreground">
          <Loader2 className="mr-2 inline h-4 w-4 animate-spin" /> Loading providers…
        </CardContent>
      </Card>
    );

  const local = p.providers[0];
  const r2 = p.providers[1];
  const bunny = p.providers[2];

  return (
    <div className="space-y-4">
      {/* Local Filesystem */}
      <SectionCard icon={HardDriveDownload} title="Local Filesystem" description="The active driver — measured on every status read (60 s server cache)">
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <StatusChip status={local.status} />
            <HealthDot ok={local.accessible} label="Directory accessible" />
            <span className="text-xs text-muted-foreground">measured {timeAgo(local.usage.measuredAt)}</span>
          </div>
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
            <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Upload directory</dt>
              <dd className="mt-0.5 break-all font-medium">{local.dir}</dd>
            </div>
            <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Managed usage</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {fmtCount(local.usage.files)} files · {fmtBytes(local.usage.bytes)}
              </dd>
            </div>
            <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Disk capacity</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                {local.disk.freeBytes !== null ? `${fmtBytes(local.disk.freeBytes)} free of ${fmtBytes(local.disk.totalBytes)}` : "Unavailable"}
              </dd>
            </div>
          </dl>
          {local.uploadsDirOverride ? (
            <p className="text-[11px] text-muted-foreground">UPLOADS_DIR override active — the directory lives at the configured absolute path.</p>
          ) : null}
          {local.errors.length > 0 ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">
              {local.errors.map((err) => (
                <p key={err}>{err}</p>
              ))}
            </div>
          ) : null}
          {local.usage.truncated ? (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">Walk truncated at the safety cap — totals are lower bounds.</p>
          ) : null}
        </div>
      </SectionCard>

      {/* Cloudflare R2 */}
      <SectionCard icon={Cloud} title="Cloudflare R2" description="Implemented driver, dormant until the STORAGE_MODE=r2 deploy-day flip">
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <StatusChip status={PROVIDER_STATUS_LABEL[r2.status] ?? r2.status} />
            <span className="text-xs text-muted-foreground">{r2.driverState.replace(/_/g, " ")}</span>
          </div>

          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-5">
            {(
              [
                ["R2_ACCOUNT_ID", r2.envs.account],
                ["R2_ACCESS_KEY_ID", r2.envs.accessKeyId],
                ["R2_SECRET_ACCESS_KEY", r2.envs.secretAccessKey],
                ["R2_BUCKET", r2.envs.bucket],
                ["R2_PUBLIC_BASE_URL", r2.envs.publicBaseUrl],
              ] as const
            ).map(([label, present]) => (
              <div key={label} className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <p className="truncate text-[10px] font-medium text-muted-foreground" title={label}>
                  {label}
                </p>
                <CheckRow ok={present}>{present ? "configured" : "missing"}</CheckRow>
              </div>
            ))}
          </div>

          {r2.publicBaseUrl ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-teal-200/60 bg-teal-50/40 px-3 py-2 text-xs dark:border-teal-900 dark:bg-teal-950/20">
              <span className="text-muted-foreground">Public delivery origin (non-secret)</span>
              <span className="font-medium text-teal-800 dark:text-teal-300">{r2.publicBaseUrl}</span>
            </div>
          ) : null}

          {r2.notes.map((n) => (
            <p key={n} className="text-[11px] leading-snug text-muted-foreground">
              • {n}
            </p>
          ))}

          {/* Connection test */}
          <div className="rounded-lg border border-slate-200/70 px-3 py-3 dark:border-slate-800">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1.5">
                <p className="text-xs font-semibold">Connection test</p>
                <p className="max-w-md text-[11px] leading-snug text-muted-foreground">
                  Read-only signed HEAD against the bucket. The write probe additionally PUTs + DELETEs a 1-byte object
                  under uploads/media-infra-probe/ — the exact key is reported if cleanup ever fails.
                </p>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox checked={write} onCheckedChange={(v) => setWrite(v === true)} disabled={!canTest || testing} />
                  Include write probe (PUT + DELETE)
                </label>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" onClick={runTest} disabled={!canTest || testing} className="min-h-[36px]">
                  {testing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
                  {canTest ? "Test R2 connection" : "Test (needs media.infra cap)"}
                </Button>
              </div>
            </div>

            {testResult ? (
              <div className="mt-3 space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <StatusChip status={testResult.result.startsWith("OK") ? "active" : "failed"} />
                  <span className="font-semibold">{testResult.result}</span>
                  <span className="text-muted-foreground">{fmtDT(testResult.testedAt)}</span>
                  {testResult.write ? <Badge variant="outline" className="text-[10px]">write probe</Badge> : null}
                </div>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-[11px]">Stage</TableHead>
                      <TableHead className="text-[11px]">Code</TableHead>
                      <TableHead className="text-[11px]">ms</TableHead>
                      <TableHead className="text-[11px]">Detail</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {testResult.stages.map((s) => (
                      <TableRow key={s.stage}>
                        <TableCell className="py-1.5 text-xs capitalize">{s.stage}</TableCell>
                        <TableCell className="py-1.5 text-xs">
                          <span className={s.ok ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}>{s.code}</span>
                        </TableCell>
                        <TableCell className="py-1.5 text-xs tabular-nums">{s.ms}</TableCell>
                        <TableCell className="max-w-[280px] py-1.5 text-xs text-muted-foreground">{s.detail ?? "—"}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
                {testResult.notes.map((n) => (
                  <p key={n} className="text-[11px] leading-snug text-muted-foreground">
                    • {n}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </SectionCard>

      {/* Bunny.net */}
      <SectionCard icon={Database} title="Bunny.net" description="Future integration — not part of Phase 0">
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <StatusChip status={PROVIDER_STATUS_LABEL[bunny.status] ?? bunny.status} />
            <span className="text-xs text-muted-foreground">driver {bunny.driverState.replace(/_/g, " ")}</span>
          </div>
          {bunny.notes.map((n) => (
            <p key={n} className="text-[11px] leading-snug text-muted-foreground">
              • {n}
            </p>
          ))}
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
            No Bunny credentials are requested or stored anywhere in this console. Integration requires separate authorization
            (generic S3-compatible driver for Bunny Storage + a separate Pull-Zone/CDN config surface).
          </p>
        </div>
      </SectionCard>
    </div>
  );
}
