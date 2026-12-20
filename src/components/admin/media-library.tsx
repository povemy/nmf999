"use client";
// ============================================================================
// MEDIA LIBRARY — Phase 1 read-only registry browser (authorized 2026-12-17).
// ----------------------------------------------------------------------------
// The third internal tab of the Media Infrastructure console (never a
// separate menu item): a compact, operational, responsive window into the
// Central Media Registry. Reads the REGISTRY only — it never scans the
// filesystem on request, never reconstructs the inventory from disk.
//
// Sections:
//   KPI row        — registered assets / bytes / the three reference-coverage
//                    tiers / missing files (registry values ONLY).
//   Ops panel      — cap-gated (media.infra, MFA-protected server-side)
//                    backfill dry-run / apply + reference reconciliation.
//                    The ONLY write surface in this phase; everything else is
//                    strictly read-only.
//   Filters + list — server-side pagination, search, provider/type/source/
//                    reference-status/date filters, sorting, detail dialog.
//
// HONESTY RULES baked into the UI:
//   • "Unreferenced (scanned)" and "Unknown scan" are labelled as UNKNOWN /
//     NOT-PROOF-OF-DELETABLE — zero references never shows a delete affordance.
//   • Registered storage bytes are the MANAGED-uploads measurement — the
//     registry note explains the categories outside the registry (external
//     URLs, repo static assets, Base64 in Postgres).
//   • No delete/replace/migrate/edit controls exist anywhere here.
// ============================================================================
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Boxes,
  Database,
  FileSearch,
  FileWarning,
  FolderSearch,
  HelpCircle,
  Images,
  Link2,
  LinkIcon,
  Loader2,
  PlayCircle,
  RefreshCw,
  ScanSearch,
  Server,
  Unlink,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  CopyButton,
  EmptyState,
  ErrorState,
  HealthDot,
  KpiCard,
  Pager,
  StatusChip,
  TableSkeleton,
  fmtDT,
  timeAgo,
} from "./ui-bits";
import { apiGet, apiSend, useApi, useDebounced } from "./use-api";
import type {
  MediaLibraryStatsData,
  MediaLibraryRow,
  MediaLibraryAssetDetail,
  MediaLibraryBackfillData,
  MediaLibraryReconcileData,
} from "@/lib/types/api-contract";

/* ------------------------------------------------------------------ helpers */

function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return "—";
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

const SOURCE_LABEL: Record<string, string> = {
  campaign_upload: "Campaign upload",
  import_image_copy: "Import copy",
  legacy_backfill: "Legacy backfill",
  other: "Other",
};

const STATUS_LABEL: Record<string, string> = {
  active: "Active",
  registration_pending: "Registration pending",
  missing: "Missing on disk",
  orphaned: "Orphaned (reserved)",
  processing: "Processing (reserved)",
  pending_deletion: "Pending deletion",
  quarantined: "Quarantined",
  deleted: "Deleted (tombstone)",
};

const MEDIA_TYPE_ICON: Record<string, LucideIcon> = {
  image: Images,
  video: PlayCircle,
  audio: PlayCircle,
  other: Boxes,
  unknown: HelpCircle,
};

/** Registry-only preview: renders an <img> only for image assets with a
 *  usable public URL; everything else gets an honest type icon. */
function AssetPreview({ row, size = 36 }: { row: Pick<MediaLibraryRow, "mediaType" | "publicUrl" | "originalFilename">; size?: number }) {
  const Icon = MEDIA_TYPE_ICON[row.mediaType] ?? Boxes;
  const canRender = row.mediaType === "image" && row.publicUrl && (row.publicUrl.startsWith("/") || row.publicUrl.startsWith("https://"));
  if (canRender) {
    return (
      // Registry-only preview; raw <img> is intentional here (external/relative
      // uploads URLs are not processed by next/image).
      <img
        src={row.publicUrl as string}
        alt={row.originalFilename ?? row.publicUrl as string}
        loading="lazy"
        width={size}
        height={size}
        className="shrink-0 rounded-md border border-slate-200 object-cover dark:border-slate-800"
      />
    );
  }
  return (
    <span className="flex items-center justify-center rounded-md border border-slate-200 bg-slate-50 dark:border-slate-800 dark:bg-slate-900" style={{ width: size, height: size }}>
      <Icon className="h-4 w-4 text-muted-foreground" />
    </span>
  );
}

/* --------------------------------------------------------------- section */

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

/* ================================================================ the tab */

export function MediaLibraryTab({ canOperate }: { canOperate: boolean }) {
  const stats = useApi<MediaLibraryStatsData>("/api/admin/media-infra/library/stats");

  /* ---- list filters + pagination (server-side; the URL drives useApi) --- */
  const [q, setQ] = useState("");
  const debouncedQ = useDebounced(q, 400);
  const [provider, setProvider] = useState("all");
  const [mediaType, setMediaType] = useState("all");
  const [source, setSource] = useState("all");
  const [refs, setRefs] = useState("any");
  const [from, setFrom] = useState("");
  const [sort, setSort] = useState("createdAt");
  const [order, setOrder] = useState("desc");
  const [page, setPage] = useState(1);
  const size = 20;

  const listUrl = useMemo(() => {
    const params = new URLSearchParams();
    params.set("page", String(page));
    params.set("size", String(size));
    if (debouncedQ.trim() !== "") params.set("q", debouncedQ.trim().slice(0, 200));
    if (provider !== "all") params.set("provider", provider);
    if (mediaType !== "all") params.set("type", mediaType);
    if (source !== "all") params.set("source", source);
    if (refs !== "any") params.set("refs", refs);
    if (from !== "") params.set("from", `${from}T00:00:00Z`);
    params.set("sort", sort);
    params.set("order", order);
    return `/api/admin/media-infra/library?${params.toString()}`;
  }, [page, debouncedQ, provider, mediaType, source, refs, from, sort, order]);

  const list = useApi<MediaLibraryRow[]>(listUrl);
  const meta = list.meta;

  // Reset to page 1 whenever any filter (not the page) changes.
  useEffect(() => {
    setPage(1);
  }, [debouncedQ, provider, mediaType, source, refs, from, sort, order]);

  /* ---- detail dialog ---- */
  const [detailId, setDetailId] = useState<string | null>(null);
  const detail = useApi<MediaLibraryAssetDetail>(detailId ? `/api/admin/media-infra/library/${detailId}` : null);

  const s = stats.data?.registry;

  return (
    <div className="space-y-4">
      {/* KPI row — registry values only */}
      {stats.error ? (
        <ErrorState message={stats.error} onRetry={() => void stats.refetch()} />
      ) : !s ? (
        <TableSkeleton rows={4} cols={6} />
      ) : (
        <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
          <KpiCard label="Registered Assets" value={fmtCount(s.totalAssets)} sub={s.byProvider.map((p) => `${fmtCount(p.count)} ${p.provider}`).join(" · ") || "none registered yet"} icon={Database} tone="teal" />
          <KpiCard label="Registered Storage" value={s.totalRegisteredBytes !== null ? fmtBytes(s.totalRegisteredBytes) : "—"} sub="managed uploads recorded by the registry" icon={Server} />
          <KpiCard label="Referenced" value={fmtCount(s.referencedAssets)} sub="≥1 verified business reference" icon={Link2} tone="emerald" />
          <KpiCard label="Unreferenced (scanned)" value={fmtCount(s.unreferencedScanned)} sub="NOT proof of deletable" icon={Unlink} />
          <KpiCard label="Unknown Scan" value={fmtCount(s.unknownScanStatus)} sub="never covered by a scan" icon={HelpCircle} />
          <KpiCard label="Missing on Disk" value={fmtCount(s.missingAssets)} sub="registered but file absent" icon={FileWarning} tone={s.missingAssets > 0 ? "red" : "plain"} />
        </div>
      )}

      {/* Registry coverage + ops */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <SectionCard icon={Database} title="Registry Coverage" description="Registered managed uploads by provider, type and source — plus the honest scope note">
          {!s ? (
            <p className="text-xs text-muted-foreground">Loading…</p>
          ) : (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <p className="text-muted-foreground">By provider</p>
                  <p className="mt-0.5 font-medium">
                    {s.byProvider.length === 0 ? "No assets registered yet" : s.byProvider.map((p) => `${p.provider}: ${fmtCount(p.count)} (${fmtBytes(p.bytes)})`).join(" · ")}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <p className="text-muted-foreground">By media type</p>
                  <p className="mt-0.5 font-medium">
                    {s.byMediaType.length === 0 ? "—" : s.byMediaType.map((t) => `${t.type}: ${fmtCount(t.count)}`).join(" · ")}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <p className="text-muted-foreground">By source</p>
                  <p className="mt-0.5 font-medium">
                    {s.bySource.length === 0 ? "—" : s.bySource.map((x) => `${SOURCE_LABEL[x.source] ?? x.source}: ${fmtCount(x.count)}`).join(" · ")}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <p className="text-muted-foreground">Last backfill / reconcile</p>
                  <p className="mt-0.5 font-medium">
                    {s.lastBackfillAt ? timeAgo(s.lastBackfillAt) : "never"} · {s.lastReconcileAt ? timeAgo(s.lastReconcileAt) : "never"}
                  </p>
                </div>
              </div>
              <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
                {stats.data?.registryNote}
              </p>
              {s.latestRegistrations.length > 0 ? (
                <div className="space-y-1.5">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Latest registrations</p>
                  {s.latestRegistrations.map((r) => (
                    <div key={r.id} className="flex items-center justify-between gap-2 rounded-lg border border-slate-200/70 px-3 py-1.5 text-xs dark:border-slate-800">
                      <span className="flex min-w-0 items-center gap-2">
                        <AssetPreview row={{ mediaType: "image", publicUrl: r.storageKey ? null : null, originalFilename: r.storageKey }} size={24} />
                        <span className="max-w-[220px] truncate" title={r.storageKey}>{r.storageKey.split("/").pop()}</span>
                      </span>
                      <span className="shrink-0 text-muted-foreground">
                        {SOURCE_LABEL[r.source] ?? r.source} · {fmtBytes(r.byteSize)} · {timeAgo(r.createdAt)}
                      </span>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          )}
        </SectionCard>

        <RegistryOps canOperate={canOperate} onDone={() => { void stats.refetch(); void list.refetch(); }} />
      </div>

      {/* Filters */}
      <Card className="py-0">
        <CardContent className="px-4 py-4 sm:px-6">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7">
            <div className="relative sm:col-span-2">
              <FileSearch className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Search filename, storage key, URL or checksum…"
                className="h-9 pl-8 text-xs"
                aria-label="Search media library"
              />
            </div>
            <Select value={provider} onValueChange={setProvider}>
              <SelectTrigger className="h-9 text-xs" aria-label="Filter by provider"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All providers</SelectItem>
                <SelectItem value="local">Local</SelectItem>
                <SelectItem value="r2">R2</SelectItem>
                <SelectItem value="bunny">Bunny</SelectItem>
                <SelectItem value="s3">S3</SelectItem>
                <SelectItem value="other">Other</SelectItem>
              </SelectContent>
            </Select>
            <Select value={mediaType} onValueChange={setMediaType}>
              <SelectTrigger className="h-9 text-xs" aria-label="Filter by media type"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All types</SelectItem>
                <SelectItem value="image">Images</SelectItem>
                <SelectItem value="video">Video</SelectItem>
                <SelectItem value="audio">Audio</SelectItem>
                <SelectItem value="other">Other</SelectItem>
                <SelectItem value="unknown">Unknown MIME</SelectItem>
              </SelectContent>
            </Select>
            <Select value={source} onValueChange={setSource}>
              <SelectTrigger className="h-9 text-xs" aria-label="Filter by upload source"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All sources</SelectItem>
                {Object.entries(SOURCE_LABEL).map(([value, label]) => (
                  <SelectItem key={value} value={value}>{label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={refs} onValueChange={setRefs}>
              <SelectTrigger className="h-9 text-xs" aria-label="Filter by reference status"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="any">Any reference state</SelectItem>
                <SelectItem value="referenced">Referenced</SelectItem>
                <SelectItem value="unreferenced">Unreferenced (scanned)</SelectItem>
                <SelectItem value="unknown">Unknown scan</SelectItem>
              </SelectContent>
            </Select>
            <div className="flex items-center gap-2">
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="h-9 text-xs" aria-label="Filter by upload date from" />
            </div>
            <Select value={`${sort}:${order}`} onValueChange={(v) => { const [s2, o2] = v.split(":"); setSort(s2); setOrder(o2); }}>
              <SelectTrigger className="h-9 text-xs" aria-label="Sort order"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="createdAt:desc">Newest first</SelectItem>
                <SelectItem value="createdAt:asc">Oldest first</SelectItem>
                <SelectItem value="byteSize:desc">Largest first</SelectItem>
                <SelectItem value="byteSize:asc">Smallest first</SelectItem>
                <SelectItem value="originalFilename:asc">Filename A→Z</SelectItem>
                <SelectItem value="originalFilename:desc">Filename Z→A</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </CardContent>
      </Card>

      {/* Table */}
      {list.error ? (
        <ErrorState message={list.error} onRetry={() => void list.refetch()} />
      ) : list.loading ? (
        <TableSkeleton rows={8} cols={8} />
      ) : !list.data || list.data.length === 0 ? (
        <EmptyState title="No registered media assets match" hint="Assets appear here as uploads are registered (campaign uploads + import copies), or after a backfill of existing managed files. No deletion or migration controls exist in this phase." />
      ) : (
        <Card className="py-0">
          <CardContent className="px-0 pb-3 pt-0 sm:px-0">
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4 text-[11px] sm:pl-6">Preview</TableHead>
                    <TableHead className="text-[11px]">Filename</TableHead>
                    <TableHead className="hidden text-[11px] md:table-cell">Type</TableHead>
                    <TableHead className="hidden text-[11px] lg:table-cell">MIME</TableHead>
                    <TableHead className="text-[11px]">Size</TableHead>
                    <TableHead className="hidden text-[11px] sm:table-cell">Provider</TableHead>
                    <TableHead className="hidden text-[11px] md:table-cell">Source</TableHead>
                    <TableHead className="hidden text-[11px] xl:table-cell">Owner</TableHead>
                    <TableHead className="text-[11px]">Refs</TableHead>
                    <TableHead className="text-[11px]">Status</TableHead>
                    <TableHead className="pr-4 text-right text-[11px] sm:pr-6">Uploaded</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.data.map((row) => (
                    <TableRow key={row.id} className="cursor-pointer" onClick={() => setDetailId(row.id)}>
                      <TableCell className="pl-4 py-2 sm:pl-6">
                        <AssetPreview row={row} />
                      </TableCell>
                      <TableCell className="max-w-[180px] py-2">
                        <p className="truncate text-xs font-medium" title={row.originalFilename ?? row.storageKey}>{row.originalFilename ?? row.storageKey.split("/").pop()}</p>
                        <p className="truncate text-[10px] text-muted-foreground" title={row.storageKey}>{row.storageKey}</p>
                      </TableCell>
                      <TableCell className="hidden py-2 text-xs capitalize md:table-cell">{row.mediaType}</TableCell>
                      <TableCell className="hidden max-w-[140px] truncate py-2 text-xs text-muted-foreground lg:table-cell" title={row.mimeType ?? "—"}>{row.mimeType ?? "—"}</TableCell>
                      <TableCell className="py-2 text-xs tabular-nums">{fmtBytes(row.byteSize)}</TableCell>
                      <TableCell className="hidden py-2 text-xs capitalize sm:table-cell">{row.storageProvider}</TableCell>
                      <TableCell className="hidden py-2 text-xs md:table-cell">{SOURCE_LABEL[row.source] ?? row.source}</TableCell>
                      <TableCell className="hidden max-w-[160px] truncate py-2 text-xs text-muted-foreground xl:table-cell">
                        {row.ownerType ? `${row.ownerType}${row.ownerId ? ` ${row.ownerId.slice(0, 8)}` : " (awaiting)"}` : "—"}
                      </TableCell>
                      <TableCell className="py-2 text-xs tabular-nums">
                        {row.referenceCount > 0 ? (
                          <Badge variant="outline" className="border-emerald-200 bg-emerald-50 text-[10px] font-bold text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300">{row.referenceCount}</Badge>
                        ) : row.referenceScanStatus === "scanned" ? (
                          <Badge variant="outline" className="text-[10px] text-muted-foreground">0</Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] text-amber-600 dark:text-amber-400">?</Badge>
                        )}
                      </TableCell>
                      <TableCell className="py-2 text-xs">
                        <div className="flex flex-col items-start gap-0.5">
                          <StatusChip status={STATUS_LABEL[row.status] ?? row.status} />
                          {row.referenceScanStatus === "pending" ? <span className="text-[10px] text-muted-foreground">scan: pending</span> : null}
                        </div>
                      </TableCell>
                      <TableCell className="whitespace-nowrap pr-4 py-2 text-right text-xs text-muted-foreground sm:pr-6" title={fmtDT(row.createdAt)}>{timeAgo(row.createdAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            <div className="px-4 sm:px-6">
              <Pager
                page={page}
                size={size}
                total={meta?.total ?? list.data.length}
                onPrev={() => setPage((p) => Math.max(1, p - 1))}
                onNext={() => setPage((p) => p + 1)}
              />
            </div>
          </CardContent>
        </Card>
      )}

      {/* Detail dialog */}
      <AssetDetailDialog detail={detail.data} loading={detail.loading} error={detail.error} onClose={() => setDetailId(null)} onRetry={() => void detail.refetch()} />
    </div>
  );
}

/* ------------------------------------------------------- backfill/reconcile */

function RegistryOps({ canOperate, onDone }: { canOperate: boolean; onDone: () => void }) {
  const [busy, setBusy] = useState<"dry" | "apply" | "reconcile" | null>(null);
  const [backfillResult, setBackfillResult] = useState<MediaLibraryBackfillData | null>(null);
  const [reconcileResult, setReconcileResult] = useState<MediaLibraryReconcileData | null>(null);

  const runBackfill = async (dryRun: boolean) => {
    setBusy(dryRun ? "dry" : "apply");
    setBackfillResult(null);
    try {
      const result = await apiSend<MediaLibraryBackfillData>("/api/admin/media-infra/library/backfill", "POST", { dryRun });
      setBackfillResult(result);
      toast.success(dryRun ? "Backfill dry-run inventory complete" : "Backfill applied", {
        description: `${result.scannedFiles} scanned · ${dryRun ? result.wouldRegister : result.registered} ${dryRun ? "would register" : "registered"} · ${result.duplicates} duplicates`,
      });
      onDone();
    } catch (e) {
      toast.error("Backfill failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setBusy(null);
    }
  };

  const runReconcile = async () => {
    setBusy("reconcile");
    setReconcileResult(null);
    try {
      const result = await apiSend<MediaLibraryReconcileData>("/api/admin/media-infra/library/reconcile", "POST", {});
      setReconcileResult(result);
      toast.success("Reference reconciliation complete", {
        description: `${result.scannedValues} values scanned · ${result.matchedValues} matched · ${result.staleMarked} stale`,
      });
      onDone();
    } catch (e) {
      toast.error("Reconciliation failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <SectionCard icon={Wrench} title="Registry Operations" description="Backfill + reference reconciliation — the only registry write surface in Phase 1 (non-destructive by construction)">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void runBackfill(true)} disabled={!canOperate || busy !== null} className="min-h-[36px]">
            {busy === "dry" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <FolderSearch className="mr-1.5 h-3.5 w-3.5" />}
            Dry-run inventory
          </Button>
          <Button variant="outline" size="sm" onClick={() => void runBackfill(false)} disabled={!canOperate || busy !== null} className="min-h-[36px]">
            {busy === "apply" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Database className="mr-1.5 h-3.5 w-3.5" />}
            Apply backfill
          </Button>
          <Button size="sm" onClick={() => void runReconcile()} disabled={!canOperate || busy !== null} className="min-h-[36px]">
            {busy === "reconcile" ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="mr-1.5 h-3.5 w-3.5" />}
            Run reconciliation
          </Button>
          {!canOperate ? (
            <span className="text-[11px] text-muted-foreground">Requires the media.infra capability (superadmin / ops, MFA-verified server-side).</span>
          ) : null}
        </div>

        {backfillResult ? (
          <div className="space-y-2 rounded-lg border border-slate-200/70 px-3 py-3 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <StatusChip status={backfillResult.dryRun ? "inactive" : "active"} />
              <span className="font-semibold">{backfillResult.dryRun ? "Dry-run inventory" : "Backfill applied"}</span>
              <span className="text-muted-foreground">{fmtDT(backfillResult.startedAt)} · {backfillResult.durationMs} ms</span>
            </div>
            <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              {[
                ["Scanned files", fmtCount(backfillResult.scannedFiles)],
                ["Eligible", fmtCount(backfillResult.eligible)],
                [backfillResult.dryRun ? "Would register" : "Registered", fmtCount(backfillResult.dryRun ? backfillResult.wouldRegister : backfillResult.registered)],
                ["Duplicates", fmtCount(backfillResult.duplicates)],
                ["Unsupported", fmtCount(backfillResult.skipped.unsupported)],
                ["Unknown signature", fmtCount(backfillResult.skipped.unknownSignature)],
                ["Missing marked", fmtCount(backfillResult.missingMarked)],
                ["Errors", fmtCount(backfillResult.skipped.errors)],
              ].map(([label, value]) => (
                <div key={label} className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {backfillResult.accessError ? (
              <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300">{backfillResult.accessError}</p>
            ) : null}
            {backfillResult.files.length > 0 ? (
              <div className="max-h-48 overflow-y-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-[11px]">Storage key</TableHead>
                      <TableHead className="text-[11px]">Bytes</TableHead>
                      <TableHead className="text-[11px]">MIME</TableHead>
                      <TableHead className="text-[11px]">Outcome</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {backfillResult.files.slice(0, 100).map((f) => (
                      <TableRow key={f.storageKey}>
                        <TableCell className="max-w-[220px] truncate py-1.5 text-xs" title={f.storageKey}>{f.storageKey}</TableCell>
                        <TableCell className="py-1.5 text-xs tabular-nums">{fmtBytes(f.bytes)}</TableCell>
                        <TableCell className="py-1.5 text-xs">{f.mime ?? "—"}</TableCell>
                        <TableCell className="py-1.5 text-xs">
                          <span className={f.outcome === "registered" || f.outcome === "would_register" ? "text-emerald-700 dark:text-emerald-400" : f.outcome === "duplicate" ? "text-amber-600 dark:text-amber-400" : "text-muted-foreground"}>
                            {f.outcome.replace(/_/g, " ")}
                            {f.error ? ` — ${f.error}` : ""}
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            ) : null}
            {backfillResult.notes.map((n) => (
              <p key={n} className="text-[11px] leading-snug text-muted-foreground">• {n}</p>
            ))}
          </div>
        ) : null}

        {reconcileResult ? (
          <div className="space-y-2 rounded-lg border border-slate-200/70 px-3 py-3 dark:border-slate-800">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <StatusChip status="active" />
              <span className="font-semibold">Reference reconciliation</span>
              <span className="text-muted-foreground">{fmtDT(reconcileResult.startedAt)} · {reconcileResult.durationMs} ms</span>
            </div>
            <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              {[
                ["Assets in registry", fmtCount(reconcileResult.assetsInRegistry)],
                ["Values scanned", fmtCount(reconcileResult.scannedValues)],
                ["Matched values", fmtCount(reconcileResult.matchedValues)],
                ["New references", fmtCount(reconcileResult.newReferences)],
                ["Refreshed", fmtCount(reconcileResult.refreshedReferences)],
                ["Stale marked", fmtCount(reconcileResult.staleMarked)],
                ["External URLs (not matched)", fmtCount(reconcileResult.unmatched.external)],
                ["Repo static (not matched)", fmtCount(reconcileResult.unmatched.repoStatic)],
              ].map(([label, value]) => (
                <div key={label} className="rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            {reconcileResult.notes.map((n) => (
              <p key={n} className="text-[11px] leading-snug text-muted-foreground">• {n}</p>
            ))}
          </div>
        ) : null}

        <p className="text-[11px] leading-snug text-muted-foreground">
          Both operations are idempotent and non-destructive: no file is moved, renamed, overwritten or deleted; no business row is
          modified; reference rows are append-only (vanished URLs flip to stale). Re-runs never duplicate assets.
        </p>
      </div>
    </SectionCard>
  );
}

/* ------------------------------------------------------------ detail view */

function AssetDetailDialog({
  detail,
  loading,
  error,
  onClose,
  onRetry,
}: {
  detail: MediaLibraryAssetDetail | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onRetry: () => void;
}) {
  const open = Boolean(detail) || loading || Boolean(error);
  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" aria-describedby={undefined}>
        {!detail ? loading ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">Loading asset detail…</DialogTitle>
              <DialogDescription className="sr-only">Fetching the registry record for this media asset.</DialogDescription>
            </DialogHeader>
            <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" /> Loading asset detail…
            </div>
          </>
        ) : error ? (
          <>
            <DialogHeader>
              <DialogTitle className="text-base">Asset detail unavailable</DialogTitle>
              <DialogDescription className="sr-only">The registry record could not be loaded.</DialogDescription>
            </DialogHeader>
            <ErrorState message={error} onRetry={onRetry} />
          </>
        ) : null : (
          <div className="space-y-4">
            <DialogHeader>
              <div className="flex items-center gap-3">
                <AssetPreview row={detail} size={48} />
                <div className="min-w-0">
                  <DialogTitle className="truncate text-base">{detail.originalFilename ?? detail.storageKey.split("/").pop()}</DialogTitle>
                  <DialogDescription className="text-xs">
                    {SOURCE_LABEL[detail.source] ?? detail.source} · {detail.mediaType} · registered {timeAgo(detail.createdAt)}
                  </DialogDescription>
                </div>
              </div>
            </DialogHeader>

            <div className="flex flex-wrap items-center gap-2">
              <StatusChip status={STATUS_LABEL[detail.status] ?? detail.status} />
              <Badge variant="outline" className="text-[10px]">provider: {detail.storageProvider}</Badge>
              <Badge variant="outline" className="text-[10px]">scan: {detail.referenceScanStatus}{detail.referenceScannedAt ? ` ${timeAgo(detail.referenceScannedAt)}` : ""}</Badge>
              <Badge variant="outline" className="text-[10px]">{detail.referenceCount} verified ref{detail.referenceCount === 1 ? "" : "s"}</Badge>
              {detail.width && detail.height ? <Badge variant="outline" className="text-[10px]">{detail.width}×{detail.height}px</Badge> : null}
            </div>

            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
              {[
                ["Storage provider", detail.storageProvider],
                ["Storage key", detail.storageKey],
                ["MIME type", detail.mimeType ?? "—"],
                ["File size", fmtBytes(detail.byteSize)],
                ["SHA-256 checksum", detail.checksumSha256 ? `${detail.checksumSha256.slice(0, 16)}…` : "—"],
                ["Duration", detail.durationMs != null ? `${detail.durationMs} ms` : "—"],
                ["Owner", detail.ownerType ? `${detail.ownerType}${detail.ownerId ? ` · ${detail.ownerId}` : " (awaiting)"}` : "—"],
                ["Uploaded by admin", detail.uploadedByAdminId ?? "—"],
                ["Uploaded by user", detail.uploadedByUserId ?? "—"],
                ["Created", fmtDT(detail.createdAt)],
                ["Last file check", detail.fileCheckedAt ? fmtDT(detail.fileCheckedAt) : "never"],
                ["Last reference scan", detail.referenceScannedAt ? fmtDT(detail.referenceScannedAt) : "never"],
              ].map(([label, value]) => (
                <div key={label} className="flex items-start justify-between gap-2 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                  <dt className="shrink-0 text-muted-foreground">{label}</dt>
                  <dd className="break-all text-right font-medium">{value}</dd>
                </div>
              ))}
            </dl>

            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Public URL</p>
              <div className="flex items-center gap-2 rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                <LinkIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 break-all">{detail.publicUrl ?? "—"}</span>
                {detail.publicUrl ? <CopyButton text={detail.publicUrl} label="Copy public URL" /> : null}
                {detail.publicUrl && (detail.publicUrl.startsWith("/") || detail.publicUrl.startsWith("https://")) ? (
                  <Button variant="outline" size="sm" className="h-7 min-h-0 px-2 text-[11px]" onClick={() => window.open(detail.publicUrl as string, "_blank", "noopener,noreferrer")}>
                    Open
                  </Button>
                ) : null}
              </div>
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Storage key</p>
              <div className="flex items-center gap-2 rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 break-all font-mono">{detail.storageKey}</span>
                <CopyButton text={detail.storageKey} label="Copy storage key" />
              </div>
            </div>

            {/* References */}
            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Known business references ({detail.references.length}{detail.references.length === 50 ? "+, capped" : ""})</p>
              {detail.references.length === 0 ? (
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                  <HealthDot ok={false} label={detail.referenceScanStatus === "scanned" ? "No discovered references (scanned — not proof of deletable)" : "Reference scan not yet run — status unknown"} />
                </div>
              ) : (
                <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-[11px]">Entity</TableHead>
                        <TableHead className="text-[11px]">Field</TableHead>
                        <TableHead className="text-[11px]">State</TableHead>
                        <TableHead className="text-[11px]">Last seen</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {detail.references.map((r) => (
                        <TableRow key={r.id}>
                          <TableCell className="max-w-[220px] py-1.5 text-xs">
                            <p className="truncate font-medium" title={r.entityLabel ?? `${r.entityType} ${r.entityId}`}>{r.entityLabel ?? `${r.entityType} ${r.entityId}`}</p>
                            <p className="truncate text-[10px] text-muted-foreground" title={r.referencedUrl}>{r.referencedUrl}</p>
                          </TableCell>
                          <TableCell className="py-1.5 text-xs">{r.fieldName}</TableCell>
                          <TableCell className="py-1.5 text-xs">
                            {r.referenceStatus === "verified" ? (
                              <span className="text-emerald-700 dark:text-emerald-400">verified</span>
                            ) : (
                              <span className="text-amber-600 dark:text-amber-400">stale</span>
                            )}
                          </TableCell>
                          <TableCell className="py-1.5 text-xs text-muted-foreground" title={fmtDT(r.lastSeenAt)}>{timeAgo(r.lastSeenAt)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>

            <p className="text-[11px] leading-snug text-muted-foreground">
              Read-only detail view — no delete, replace, migrate or edit actions exist in this phase. Zero references is not proof that an
              asset is deletable.
            </p>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
