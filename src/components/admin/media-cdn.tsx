"use client";
// ============================================================================
// MEDIA CDN MANAGEMENT TAB — Phase 2B (spec §2/§9).
// ----------------------------------------------------------------------------
// The fourth internal pill-tab of the Media Infrastructure console:
//   • per-provider CDN configuration status, delivery hostname + origin facts,
//     cache-control policy visibility, purge capability honesty;
//   • staged delivery testing (read-only against a known registered asset by
//     default; opt-in 1-byte probe with verified cleanup);
//   • HTTP response status + cache-header inspection of the test fetch;
//   • targeted cache purge for ONE registry asset (privileged dialog: typed
//     PURGE + reason + password + live TOTP; the URL is ALWAYS built
//     server-side from the registry key + validated hostname — the admin
//     never types a URL).
// Design language: shared ui-bits primitives, compact operational cards.
// ============================================================================
import { useState } from "react";
import { toast } from "sonner";
import { Cloud, Gauge, Globe, Loader2, RefreshCw, ServerCog, ShieldCheck, Zap, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  CheckRow,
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
import { apiGet, apiSend, useApi } from "./use-api";
import { useAdminCaps } from "./use-admin-caps";
import { PrivilegedActionDialog } from "./media-privileged-dialog";
import type { MediaInfraCdnData, MediaInfraCdnTestData, MediaLibraryRow } from "@/lib/types/api-contract";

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

const PROVIDER_ICON: Record<string, LucideIcon> = { local: ServerCog, r2: Cloud, bunny: Gauge };
const PROVIDER_NAME: Record<string, string> = { local: "Local Delivery", r2: "Cloudflare R2", bunny: "Bunny.net Pull Zone" };

export function MediaCdnTab({ canOperate }: { canOperate: boolean }) {
  const caps = useAdminCaps();
  const can = canOperate ?? caps.can("media.infra");
  const status = useApi<MediaInfraCdnData>("/api/admin/media-infra/cdn");

  const [testing, setTesting] = useState(false);
  const [testProvider, setTestProvider] = useState<"local" | "r2" | "bunny">("bunny");
  const [writeProbe, setWriteProbe] = useState(false);
  const [testResult, setTestResult] = useState<MediaInfraCdnTestData | null>(null);

  const [purgeOpen, setPurgeOpen] = useState(false);
  const [purgeAsset, setPurgeAsset] = useState("");
  const [purging, setPurging] = useState(false);

  // Asset search for purge targeting (registry lookup — never a URL input).
  const [search, setSearch] = useState("");
  const [searchResults, setSearchResults] = useState<MediaLibraryRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchPage, setSearchPage] = useState(1);

  const runTest = async (provider: "local" | "r2" | "bunny") => {
    setTesting(true);
    setTestResult(null);
    try {
      const data = await apiSend<MediaInfraCdnTestData>("/api/admin/media-infra/cdn/test", "POST", { provider, write: writeProbe });
      setTestResult(data);
      toast[data.result.startsWith("OK") ? "success" : "warning"](`CDN test: ${data.result}`, {
        description: data.notes[0] ?? undefined,
      });
    } catch (e) {
      toast.error("CDN delivery test failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setTesting(false);
    }
  };

  const runSearch = async (page = 1) => {
    setSearching(true);
    try {
      const params = new URLSearchParams({ page: String(page), size: "8", sort: "createdAt", order: "desc" });
      if (search.trim()) params.set("search", search.trim());
      const { data } = await apiGet<MediaLibraryRow[]>(`/api/admin/media-infra/library?${params.toString()}`);
      setSearchResults(data);
      setSearchPage(page);
    } catch (e) {
      toast.error("Asset search failed", { description: e instanceof Error ? e.message : "Unknown error" });
      setSearchResults([]);
    } finally {
      setSearching(false);
    }
  };

  const submitPurge = async (fields: { confirm: string; reason: string; password: string; code: string }) => {
    setPurging(true);
    try {
      const data = await apiSend<{ provider: string; purgedUrls: string[]; outcome: string; detail: string }>(
        "/api/admin/media-infra/cdn/purge",
        "POST",
        { assetId: purgeAsset, ...fields }
      );
      toast.success(`Purge ${data.outcome}`, { description: `${data.detail} (${data.purgedUrls.join(", ")})` });
      setPurgeOpen(false);
      setPurgeAsset("");
      void status.refetch();
    } catch (e) {
      toast.error("Cache purge failed", { description: e instanceof Error ? e.message : "Unknown error" });
    } finally {
      setPurging(false);
    }
  };

  const s = status.data;

  if (status.error) {
    return <ErrorState message={status.error} onRetry={() => void status.refetch()} />;
  }
  if (status.loading || !s) {
    return <TableSkeleton rows={4} cols={4} />;
  }

  const purgeCandidate = s.capabilities.find((c) => c.provider === "bunny");
  const anyPurge = s.capabilities.some((c) => c.purge.supported);

  return (
    <div className="space-y-4">
      {/* KPI row */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <KpiCard label="Active Delivery" value={PROVIDER_NAME[s.activeProvider] ?? s.activeProvider} />
        <KpiCard label="CDN-capable Providers" value={`${s.capabilities.filter((c) => c.provider !== "local").length} of 2`} />
        <KpiCard label="Purge Configured" value={s.capabilities.filter((c) => c.purge.configured).length + " of 2"} />
        <KpiCard label="Last Verification" value={s.capabilities.some((c) => c.lastVerification) ? "See provider cards" : "Never tested"} />
      </div>

      {/* Provider capability cards */}
      {s.capabilities.map((c) => {
        const Icon = PROVIDER_ICON[c.provider] ?? Globe;
        return (
          <Card key={c.provider} className="py-0">
            <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700 dark:bg-teal-950/40 dark:text-teal-300">
                    <Icon className="h-4 w-4" />
                  </span>
                  <div>
                    <CardTitle className="text-sm font-bold">{PROVIDER_NAME[c.provider] ?? c.provider}</CardTitle>
                    <CardDescription className="text-xs">{c.origin?.detail ?? "—"}</CardDescription>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {c.active ? <StatusChip status="active" /> : c.configured ? <StatusChip status="dormant_configured" /> : <StatusChip status="not_configured" />}
                </div>
              </div>
            </CardHeader>
            <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
              <div className="space-y-2.5">
                <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                    <dt className="text-muted-foreground">Delivery hostname</dt>
                    <dd className="max-w-[220px] truncate font-medium" title={c.deliveryHostname ?? ""}>
                      {c.deliveryHostname ?? "not configured"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3 rounded-lg border border-slate-200/70 px-3 py-2 dark:border-slate-800">
                    <dt className="text-muted-foreground">Origin kind</dt>
                    <dd className="font-medium">{c.origin?.kind ?? "—"}</dd>
                  </div>
                </dl>

                <div className="rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Cache-control policy</p>
                  <p className="mt-1 leading-snug text-muted-foreground">{c.cachePolicy ?? "—"}</p>
                </div>

                <div className="rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Targeted purge</p>
                    {c.purge.supported ? (
                      <Badge variant="outline" className={c.purge.configured ? "border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400" : "border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-400"}>
                        {c.purge.configured ? "configured" : "not configured"}
                      </Badge>
                    ) : (
                      <Badge variant="outline">not applicable</Badge>
                    )}
                  </div>
                  <p className="mt-1 leading-snug text-muted-foreground">{c.purge.note}</p>
                </div>

                <div className="flex items-center gap-3 text-xs">
                  <HealthDot ok={c.configured} label="configuration" />
                  <span className="text-muted-foreground">
                    {c.lastVerification ? (
                      <>
                        last verified <span className={c.lastVerification.result.startsWith("OK") ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}>{c.lastVerification.result}</span> {timeAgo(c.lastVerification.testedAt)}
                        {c.lastVerification.write ? <Badge variant="outline" className="ml-1.5 text-[10px]">write</Badge> : null}
                      </>
                    ) : (
                      "never verified"
                    )}
                  </span>
                </div>
              </div>
            </CardContent>
          </Card>
        );
      })}

      {/* Delivery test */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="text-sm font-bold">CDN delivery test</CardTitle>
          <CardDescription className="text-xs">
            Read-only: fetches a KNOWN registered asset through the provider&apos;s public origin (HTTP status + cache headers). The opt-in probe uploads + verifies + cleans a 1-byte object end-to-end.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                {(["local", "r2", "bunny"] as const).map((p) => (
                  <Button key={p} size="sm" variant={testProvider === p ? "default" : "outline"} onClick={() => setTestProvider(p)} disabled={testing} className="min-h-[32px] text-xs">
                    {PROVIDER_NAME[p]}
                  </Button>
                ))}
              </div>
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                <Checkbox checked={writeProbe} onCheckedChange={(v) => setWriteProbe(v === true)} disabled={testing} />
                Include 1-byte write probe (upload + delivery + verified cleanup)
              </label>
            </div>
            <Button size="sm" onClick={() => void runTest(testProvider)} disabled={testing || !can} className="min-h-[36px]">
              {testing ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Zap className="mr-1.5 h-3.5 w-3.5" />}
              {can ? `Test ${PROVIDER_NAME[testProvider]} delivery` : "Test (needs media.infra cap)"}
            </Button>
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
                  {testResult.stages.map((st) => (
                    <TableRow key={st.stage}>
                      <TableCell className="py-1.5 text-xs capitalize">{st.stage}</TableCell>
                      <TableCell className="py-1.5 text-xs">
                        <span className={st.ok ? "text-emerald-700 dark:text-emerald-400" : "text-rose-600 dark:text-rose-400"}>{st.code}</span>
                      </TableCell>
                      <TableCell className="py-1.5 text-xs tabular-nums">{st.ms}</TableCell>
                      <TableCell className="max-w-[280px] py-1.5 text-xs text-muted-foreground">{st.detail ?? "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              {testResult.response ? (
                <div className="rounded-lg border border-slate-200/70 px-3 py-2 text-xs dark:border-slate-800">
                  <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Response inspection · {testResult.response.url}</p>
                  <div className="mt-1 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                    <p className="text-muted-foreground">
                      HTTP <span className="font-semibold text-foreground">{testResult.response.status}</span> · {fmtBytes(testResult.response.bytes)}
                    </p>
                    {Object.entries(testResult.response.headers).map(([k, v]) => (
                      <p key={k} className="text-muted-foreground">
                        <span className="font-semibold text-foreground">{k}</span>: {v}
                      </p>
                    ))}
                  </div>
                </div>
              ) : null}
              {testResult.notes.map((n) => (
                <p key={n} className="text-[11px] leading-snug text-muted-foreground">
                  • {n}
                </p>
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* Targeted purge */}
      <Card className="py-0">
        <CardHeader className="px-4 pt-4 sm:px-6 sm:pt-5">
          <CardTitle className="flex items-center gap-2 text-sm font-bold">
            <ShieldCheck className="h-4 w-4 text-teal-600" /> Targeted cache purge
          </CardTitle>
          <CardDescription className="text-xs">
            Purge is ASSET-based: you select a registry asset — the purge URL is constructed server-side from its storage key + the validated provider hostname. Arbitrary URLs can never be submitted. Privileged: typed PURGE + reason + password + live authenticator code.
          </CardDescription>
        </CardHeader>
        <CardContent className="px-4 pb-4 pt-2 sm:px-6 sm:pb-5">
          {!anyPurge ? (
            <EmptyState title="No purge-capable provider" hint="Local delivery has no CDN cache; configure R2 (Cloudflare token) or Bunny (account API key) to enable targeted purging." />
          ) : purgeCandidate && !purgeCandidate.purge.configured && !s.capabilities.find((c) => c.provider === "r2")?.purge.configured ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-snug text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
              Purge credentials are not configured for any CDN provider. Set BUNNY_ACCOUNT_API_KEY (Bunny account API key — separate from the Storage Zone password) or CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID to enable this control. It stays honestly unavailable until then.
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search the registry for an asset (key, filename, URL)…"
                  className="min-h-[40px]"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void runSearch(1);
                  }}
                />
                <Button variant="outline" size="sm" onClick={() => void runSearch(1)} disabled={searching} className="min-h-[36px]">
                  {searching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null} Search
                </Button>
              </div>

              {searchResults ? (
                <div className="overflow-x-auto rounded-lg border border-slate-200/70 dark:border-slate-800">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-[11px]">Asset</TableHead>
                        <TableHead className="text-[11px]">Provider</TableHead>
                        <TableHead className="text-[11px]">Public URL</TableHead>
                        <TableHead className="text-[11px]">Action</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {searchResults.length === 0 ? (
                        <TableRow>
                          <TableCell colSpan={4} className="py-3 text-xs text-muted-foreground">
                            No assets match the search.
                          </TableCell>
                        </TableRow>
                      ) : (
                        searchResults.map((a) => (
                          <TableRow key={a.id}>
                            <TableCell className="max-w-[200px] py-1.5 text-xs font-medium">{a.storageKey}</TableCell>
                            <TableCell className="py-1.5 text-xs">{a.storageProvider}</TableCell>
                            <TableCell className="max-w-[220px] truncate py-1.5 text-xs text-muted-foreground" title={a.publicUrl ?? ""}>
                              {a.publicUrl ?? "—"}
                            </TableCell>
                            <TableCell className="py-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={!can || (a.storageProvider !== "bunny" && a.storageProvider !== "r2")}
                                onClick={() => {
                                  setPurgeAsset(a.id);
                                  setPurgeOpen(true);
                                }}
                                className="min-h-[30px] text-xs"
                              >
                                Purge cache
                              </Button>
                            </TableCell>
                          </TableRow>
                        ))
                      )}
                    </TableBody>
                  </Table>
                  <div className="flex items-center justify-between border-t border-slate-200 px-3 py-2 text-xs text-muted-foreground dark:border-slate-800">
                    <span>Asset search results</span>
                    <Pager
                      page={searchPage}
                      size={8}
                      total={searchResults.length}
                      onPrev={() => void runSearch(searchPage - 1)}
                      onNext={() => void runSearch(searchPage + 1)}
                    />
                  </div>
                </div>
              ) : (
                <p className="text-[11px] text-muted-foreground">Search for an asset to target its cache purge. Only bunny/r2 assets can be purged (local delivery has no CDN cache).</p>
              )}

              {s.notes.map((n) => (
                <p key={n} className="text-[11px] leading-snug text-muted-foreground">
                  • {n}
                </p>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <div className="flex justify-end">
        <Button variant="outline" size="sm" onClick={() => void status.refetch()} className="min-h-[36px]">
          <RefreshCw className="mr-1.5 h-3.5 w-3.5" /> Refresh CDN status
        </Button>
      </div>

      <PrivilegedActionDialog
        open={purgeOpen}
        onOpenChange={setPurgeOpen}
        title="Purge CDN cache for this asset"
        description="The purge URL is built server-side from the asset's registry storage key and the validated provider hostname. This removes cached copies at the CDN edge — buyers will re-fetch the object on next request."
        expectedToken="PURGE"
        submitLabel="Purge cache"
        loading={purging}
        onSubmit={submitPurge}
      />
    </div>
  );
}
