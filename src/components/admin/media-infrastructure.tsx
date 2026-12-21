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
//                       (env presence + the cap-gated connection test), and
//                       Bunny.net (PHASE 2A, 2026-12-20: native HTTP Storage
//                       API driver — env presence, zone/region/Pull-Zone
//                       facts, and a staged connection test whose write probe
//                       verifies CDN delivery through the Pull Zone). Both
//                       CDN providers share the uploads/ key convention, so
//                       the same legacy /uploads/** redirect maps onto both.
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
  TONE_CLASS,
  fmtDT,
  timeAgo,
} from "./ui-bits";
import { apiGet, apiSend, useApi } from "./use-api";
import { useAdminCaps } from "./use-admin-caps";
import { MediaLibraryTab } from "./media-library";
import { MediaCdnTab } from "./media-cdn";
import { MediaLifecycleTab } from "./media-lifecycle";
import { MediaMigrationTab } from "./media-migration";
import { MediaImageProcessingTab } from "./media-image-processing";
import { MediaVideoStreamingTab } from "./media-video-streaming";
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

/* ---------------------------------------------------- Bunny status ladder */
/* Phase 2A spec §7 — the honest Bunny states. Storage-API success and CDN
 * delivery are NEVER merged into one green "Connected" badge: a provider
 * whose writes land but whose Pull Zone is unreachable is CDN_UNVERIFIED,
 * and the UI says exactly that. The ladder advances ONLY on audited test
 * evidence (lastTest from the AdminAuditLog rows the test route writes). */
type BunnyLadderState =
  | "not_integrated"
  | "not_configured"
  | "cdn_not_configured"
  | "configured"
  | "connection_failed"
  | "storage_connected"
  | "cdn_unverified"
  | "cdn_operational";

const BUNNY_LADDER: Record<BunnyLadderState, { label: string; tone: keyof typeof TONE_CLASS }> = {
  not_integrated: { label: "Not Integrated", tone: "gray" },
  not_configured: { label: "Not Configured", tone: "gray" },
  cdn_not_configured: { label: "CDN Not Configured", tone: "amber" },
  configured: { label: "Configured", tone: "gray" },
  connection_failed: { label: "Connection Failed", tone: "red" },
  storage_connected: { label: "Storage API Verified", tone: "teal" },
  cdn_unverified: { label: "CDN Unverified", tone: "amber" },
  cdn_operational: { label: "CDN Operational", tone: "emerald" },
};

function BunnyLadderChip({ state }: { state: BunnyLadderState }) {
  const { label, tone } = BUNNY_LADDER[state];
  return (
    <Badge variant="outline" className={cn(TONE_CLASS[tone], "text-[10px] font-bold tracking-wide")}>
      {label}
    </Badge>
  );
}

/** Ladder derivation from the last audited test result (shared core — the
 *  same result-to-state mapping backs both the Overview board and the
 *  Providers card; only the config-presence inputs differ). */
function ladderFromLastTest(result: string): BunnyLadderState {
  if (result === "OK_CDN_VERIFIED") return "cdn_operational";
  if (result === "CDN_UNVERIFIED") return "cdn_unverified";
  if (result === "OK" || result === "OK_WRITE_VERIFIED") return "storage_connected";
  return "connection_failed"; // AUTH_FAILED / UNREACHABLE / WRITE_FAILED / …
}

/** Providers-tab ladder: env presence + last test (the detailed source). */
function bunnyLadderProvider(
  envs: { storageZone: boolean; storagePassword: boolean; storageRegion: boolean; cdnBaseUrl: boolean },
  lastTest: { result: string } | null
): BunnyLadderState {
  if (!(envs.storageZone && envs.storagePassword && envs.storageRegion)) return "not_configured";
  if (!envs.cdnBaseUrl) return "cdn_not_configured";
  if (!lastTest) return "configured";
  return ladderFromLastTest(lastTest.result);
}

/** Overview-tab ladder: the bunny board payload carries zone/region/cdn as
 *  non-null facts plus the all-four `configured` boolean (no per-var split —
 *  the Providers tab is the detailed source). */
function bunnyLadderOverview(b: MediaInfraOverviewData["bunny"]): BunnyLadderState {
  if (!b.storageZone) return "not_configured";
  if (!b.cdnBaseUrl) return "cdn_not_configured";
  if (!b.configured) return "not_configured"; // password (or region) still missing
  if (!b.lastTest) return "configured";
  return ladderFromLastTest(b.lastTest.result);
}

/* ------------------------------------------------------------------- view */

export function MediaInfrastructureView() {
  const [tab, setTab] = useState<"overview" | "providers" | "library" | "cdn" | "lifecycle" | "migration" | "processing" | "video">("overview");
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
        description="Storage delivery status for NOMOFEE media — measured, not guessed. Phase 2B adds CDN management, the media lifecycle (safe deletion + orphan detection) and controlled storage migration with rollback. Every destructive action is privileged (MFA + password + typed confirmation) and audited."
        actions={
          <>
            <Button variant="outline" size="sm" onClick={onRefresh} disabled={refreshing} className="min-h-[36px]">
              {refreshing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              Refresh measurements
            </Button>
          </>
        }
      />

      {/* Pill tabs (Update-Center pattern — Phase 2B adds CDN, Lifecycle, Migration) */}
      <div className="flex flex-wrap items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50 p-1 dark:border-slate-800 dark:bg-slate-900">
        {(
          [
            { id: "overview", label: "Overview" },
            { id: "providers", label: "Storage Providers" },
            { id: "library", label: "Media Library" },
            { id: "cdn", label: "CDN Management" },
            { id: "lifecycle", label: "Media Lifecycle" },
            { id: "migration", label: "Storage Migration" },
            { id: "processing", label: "Image Processing" },
            { id: "video", label: "Video & Streaming" },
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
      ) : tab === "cdn" ? (
        <MediaCdnTab canOperate={canTest} />
      ) : tab === "lifecycle" ? (
        <MediaLifecycleTab canOperate={canTest} />
      ) : tab === "migration" ? (
        <MediaMigrationTab canOperate={canTest} />
      ) : tab === "processing" ? (
        <MediaImageProcessingTab canOperate={canTest} />
      ) : tab === "video" ? (
        <MediaVideoStreamingTab canOperate={canTest} />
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
          value={o.storage.mode === "local" ? "Local FS" : o.storage.mode === "r2" ? "Cloudflare R2" : "Bunny.net"}
          sub={
            o.storage.mode === "local"
              ? "public/uploads on this host"
              : o.storage.mode === "r2"
                ? "R2 object storage + custom domain"
                : `Storage Zone ${o.bunny.region ?? "?"} · Pull Zone CDN`
          }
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

        {/* BUNNY.NET (Phase 2A status board) */}
        <SectionCard
          icon={Database}
          title="Bunny.net"
          description="Third storage provider (Phase 2A) — native HTTP Storage API + Pull Zone CDN; activation requires the STORAGE_MODE=bunny deploy-day flip"
        >
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <BunnyLadderChip state={bunnyLadderOverview(o.bunny)} />
              {o.bunny.active ? <StatusChip status="active" /> : null}
              <span className="text-xs text-muted-foreground">
                {o.bunny.active ? "this provider is the ACTIVE driver" : "implemented — dormant until the STORAGE_MODE=bunny flip"}
              </span>
            </div>

            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Storage Zone</dt>
                <dd className="max-w-[200px] truncate font-medium" title={o.bunny.storageZone ?? ""}>
                  {o.bunny.storageZone ?? "—"}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Region</dt>
                <dd className="font-medium uppercase">{o.bunny.region ?? "—"}</dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Pull Zone (CDN origin)</dt>
                <dd className="max-w-[220px] truncate font-medium" title={o.bunny.cdnBaseUrl ?? ""}>
                  {o.bunny.cdnBaseUrl ?? "—"}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Last connection test</dt>
                <dd className="font-medium">
                  {o.bunny.lastTest ? (
                    <span className="flex items-center justify-end gap-1.5">
                      <span
                        className={cn(
                          o.bunny.lastTest.result.startsWith("OK")
                            ? "text-emerald-700 dark:text-emerald-400"
                            : "text-rose-600 dark:text-rose-400"
                        )}
                      >
                        {o.bunny.lastTest.result}
                      </span>
                      <span className="font-normal text-muted-foreground">{timeAgo(o.bunny.lastTest.testedAt)}</span>
                      {o.bunny.lastTest.write ? (
                        <Badge variant="outline" className="text-[10px]">write</Badge>
                      ) : null}
                    </span>
                  ) : (
                    "never tested"
                  )}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Registered Bunny assets</dt>
                <dd className="font-medium tabular-nums">{fmtCount(o.bunny.registry.assets)}</dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Registered Bunny bytes</dt>
                <dd className="font-medium tabular-nums">{fmtBytes(o.bunny.registry.bytes)}</dd>
              </div>
            </dl>

            <p className="text-[11px] leading-snug text-muted-foreground">
              Registered assets/bytes are REGISTRY-KNOWN numbers (MediaAsset rows with storageProvider="bunny") — not account-level
              storage usage, which this app has no Bunny account API access to. The Storage Zone password is presence-only and never
              displayed. Storage-API verification and CDN delivery verification are separate facts — see Storage Providers.
            </p>
          </div>
        </SectionCard>

        {/* CDN */}
        <SectionCard icon={o.cdn.active ? Cloud : CloudOff} title="CDN & Delivery" description="Edge delivery posture — clearly marked when no CDN is active">
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <StatusChip status={o.cdn.active ? "active" : "inactive"} />
              {!o.cdn.active ? (
                <span className="text-xs font-medium text-muted-foreground">No CDN is active — media is served from the application host</span>
              ) : (
                <span className="text-xs font-medium text-muted-foreground">
                  {o.storage.mode === "bunny" ? "Bunny Pull Zone delivery" : "R2 custom-domain delivery"}
                </span>
              )}
            </div>
            <dl className="space-y-2 text-xs">
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Delivery origin</dt>
                <dd className="max-w-[220px] truncate font-medium" title={o.cdn.deliveryOrigin}>
                  {o.cdn.deliveryOrigin}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Legacy /uploads/** redirect</dt>
                <dd className="font-medium">
                  {o.cdn.redirectLayer.implemented ? "Implemented" : "Missing"} · {o.cdn.redirectLayer.active ? "Active" : "Dormant"}
                  {o.cdn.redirectLayer.target ? ` → ${o.cdn.redirectLayer.target}` : ""}
                </dd>
              </div>
              <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <dt className="text-muted-foreground">Caching</dt>
                <dd className="max-w-[260px] font-medium" title={o.cdn.browserCaching}>
                  {o.cdn.browserCaching}
                </dd>
              </div>
            </dl>
            <p className="text-[11px] leading-snug text-muted-foreground">
              {o.cdn.active
                ? "The legacy /uploads/** redirect is live — old site-relative URLs 308 to the CDN origin (same uploads/ key convention on both providers)."
                : "The redirect layer activates with a future STORAGE_MODE=r2/bunny deploy-day flip — no runtime switch exists. Both CDN providers share the identical uploads/ object-key convention."}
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
  // Per-provider write-probe preference (opt-in is deliberate each time the
  // operator chooses to run a test with real writes).
  const [writePrefs, setWritePrefs] = useState<{ r2: boolean; bunny: boolean }>({ r2: false, bunny: false });
  const [testing, setTesting] = useState<"r2" | "bunny" | null>(null);
  const [testResult, setTestResult] = useState<{ provider: "r2" | "bunny"; data: MediaInfraProviderTestData } | null>(null);

  const runTest = async (provider: "r2" | "bunny") => {
    setTesting(provider);
    try {
      const body: MediaInfraProviderTestBody = { provider, write: writePrefs[provider] };
      const data = await apiSend<MediaInfraProviderTestData>("/api/admin/media-infra/providers/test", "POST", body);
      setTestResult({ provider, data });
      if (data.result.startsWith("OK")) {
        toast.success(`${provider === "r2" ? "R2" : "Bunny"} connection test passed`, { description: `result: ${data.result}` });
      } else {
        toast.error(`${provider === "r2" ? "R2" : "Bunny"} connection test failed`, { description: `result: ${data.result}` });
      }
      // Sync the cards' lastTest with the audit row the route just wrote.
      void providers.refetch();
    } catch (e) {
      toast.error("Connection test failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setTesting(null);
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
          <ProviderTestPanel
            provider="r2"
            canTest={canTest}
            testing={testing === "r2"}
            write={writePrefs.r2}
            setWrite={(v) => setWritePrefs((w) => ({ ...w, r2: v }))}
            onRun={() => void runTest("r2")}
            result={testResult?.provider === "r2" ? testResult.data : null}
          />
        </div>
      </SectionCard>

      {/* Bunny.net */}
      <SectionCard
        icon={Database}
        title="Bunny.net"
        description="Third storage provider (Phase 2A) — native HTTP Storage API + Pull Zone CDN; activates only at the STORAGE_MODE=bunny deploy-day flip"
      >
        <div className="space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <BunnyLadderChip state={bunnyLadderProvider(bunny.envs, bunny.lastTest)} />
            {bunny.status === "active" ? <StatusChip status="active" /> : null}
            <span className="text-xs text-muted-foreground">driver {bunny.driverState.replace(/_/g, " ")}</span>
          </div>

          {/* Env presence — the zone PASSWORD is presence-only; its value is
              never returned by the API and never rendered here. */}
          <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-4">
            {(
              [
                ["BUNNY_STORAGE_ZONE", bunny.envs.storageZone],
                ["BUNNY_STORAGE_PASSWORD", bunny.envs.storagePassword],
                ["BUNNY_STORAGE_REGION", bunny.envs.storageRegion],
                ["BUNNY_CDN_BASE_URL", bunny.envs.cdnBaseUrl],
              ] as const
            ).map(([label, present]) => (
              <div key={label} className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                <p className="truncate text-[10px] font-medium text-muted-foreground" title={label}>
                  {label}
                </p>
                <CheckRow ok={present}>{present ? (label.includes("PASSWORD") ? "set (hidden)" : "configured") : "missing"}</CheckRow>
              </div>
            ))}
          </div>

          {/* Non-secret configuration facts */}
          <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
            <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Storage Zone</dt>
              <dd className="max-w-[200px] truncate font-medium" title={bunny.storageZone ?? ""}>
                {bunny.storageZone ?? "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Region → Storage API host</dt>
              <dd className="max-w-[240px] truncate font-medium" title={bunny.storageHost ?? ""}>
                {bunny.region ? `${bunny.region.toUpperCase()} → ${bunny.storageHost}` : "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Pull Zone (public CDN origin)</dt>
              <dd className="max-w-[220px] truncate font-medium" title={bunny.cdnBaseUrl ?? ""}>
                {bunny.cdnBaseUrl ?? "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
              <dt className="text-muted-foreground">Last connection test</dt>
              <dd className="font-medium">
                {bunny.lastTest ? (
                  <span className="flex items-center justify-end gap-1.5">
                    <span
                      className={cn(
                        bunny.lastTest.result.startsWith("OK") ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"
                      )}
                    >
                      {bunny.lastTest.result}
                    </span>
                    <span className="font-normal text-muted-foreground">{timeAgo(bunny.lastTest.testedAt)}</span>
                    {bunny.lastTest.write ? <Badge variant="outline" className="text-[10px]">write</Badge> : null}
                  </span>
                ) : (
                  "never tested"
                )}
              </dd>
            </div>
          </dl>

          {bunny.region !== null && !bunny.regionValid ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
              BUNNY_STORAGE_REGION is set but not a supported region code — the driver will refuse to start in this state (fixed
              region→host table; no arbitrary endpoints). Correct the code before testing.
            </p>
          ) : null}

          {bunny.notes.map((n) => (
            <p key={n} className="text-[11px] leading-snug text-muted-foreground">
              • {n}
            </p>
          ))}

          {/* Connection test */}
          <ProviderTestPanel
            provider="bunny"
            canTest={canTest}
            testing={testing === "bunny"}
            write={writePrefs.bunny}
            setWrite={(v) => setWritePrefs((w) => ({ ...w, bunny: v }))}
            onRun={() => void runTest("bunny")}
            result={testResult?.provider === "bunny" ? testResult.data : null}
          />
        </div>
      </SectionCard>
    </div>
  );
}

/* ---------------------------------------------------------- connection test */

/** Shared per-provider connection-test block (Phase 0 pattern; Phase 2A
 *  extends it to Bunny — provider-specific probe descriptions only, the
 *  stage table renders identically for both). */
function ProviderTestPanel({
  provider,
  canTest,
  testing,
  write,
  setWrite,
  onRun,
  result,
}: {
  provider: "r2" | "bunny";
  canTest: boolean;
  testing: boolean;
  write: boolean;
  setWrite: (v: boolean) => void;
  onRun: () => void;
  result: MediaInfraProviderTestData | null;
}) {
  const isR2 = provider === "r2";
  const probeDescription = isR2
    ? "Read-only signed HEAD against the bucket. The write probe additionally PUTs + DELETEs a 1-byte object under uploads/media-infra-probe/ — the exact key is reported if cleanup ever fails."
    : "Read-only authenticated zone listing. The write probe additionally uploads + retrieves + deletes a 1-byte object, then verifies CDN delivery through the Pull Zone — storage success alone never qualifies as delivery verified.";

  return (
    <div className="rounded-lg border border-slate-200/70 px-3 py-3 dark:border-slate-800">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1.5">
          <p className="text-xs font-semibold">Connection test</p>
          <p className="max-w-md text-[11px] leading-snug text-muted-foreground">{probeDescription}</p>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Checkbox checked={write} onCheckedChange={(v) => setWrite(v === true)} disabled={!canTest || testing} />
            {isR2 ? "Include write probe (PUT + DELETE)" : "Include write probe (upload + CDN + cleanup)"}
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={onRun} disabled={!canTest || testing} className="min-h-[36px]">
            {testing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : null}
            {canTest ? (isR2 ? "Test R2 connection" : "Test Bunny connection") : "Test (needs media.infra cap)"}
          </Button>
        </div>
      </div>

      {result ? (
        <div className="mt-3 space-y-2 border-t border-slate-200 pt-3 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <StatusChip status={result.result.startsWith("OK") ? "active" : "failed"} />
            <span className="font-semibold">{result.result}</span>
            <span className="text-muted-foreground">{fmtDT(result.testedAt)}</span>
            {result.write ? <Badge variant="outline" className="text-[10px]">write probe</Badge> : null}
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
              {result.stages.map((s) => (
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
          {result.notes.map((n) => (
            <p key={n} className="text-[11px] leading-snug text-muted-foreground">
              • {n}
            </p>
          ))}
        </div>
      ) : null}
    </div>
  );
}
