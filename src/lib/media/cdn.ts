// ============================================================================
// src/lib/media/cdn.ts — PHASE 2B CDN management (spec §2).
// ----------------------------------------------------------------------------
// SERVER-ONLY. Three surfaces:
//
//  cdnStatus()          — per-provider CDN configuration status, delivery
//                         hostname, origin facts, cache-control policy
//                         visibility, purge capability (honest: purge is only
//                         "available" when its OWN credentials exist) and the
//                         last successful audited CDN verification.
//  testCdnDelivery()    — staged delivery verification: config → (opt-in)
//                         probe upload → CDN fetch with HTTP status +
//                         cache-header inspection → verified cleanup. The
//                         default (write=false) tests delivery of a KNOWN
//                         registered asset; the write probe additionally
//                         round-trips a 1-byte object end-to-end.
//  purgeAssetCdn()      — SAFE targeted cache purge. The purge URL is ALWAYS
//                         constructed from the validated provider hostname +
//                         a registry storage key — administrators select an
//                         ASSET, never type a URL. Bunny purge needs the
//                         ACCOUNT API key (BUNNY_ACCOUNT_API_KEY — a separate
//                         protected server-side secret, never the Storage Zone
//                         password); Cloudflare purge needs the API token +
//                         zone id pair. Unconfigured purge is reported as
//                         unavailable — never pretended.
//
// Credentials stay server-side: keys are read from env at call time, used in
// one request header, and never appear in any result, log, audit row or error
// (the established provider-test redaction discipline).
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { activeStorageDriver } from "./config";
import { providerConfigured, providerPublicBase, publicUrlFor, putObject, deleteObject, statObject } from "@/lib/storage/objects";

const CDN_PROBE_DIR = "uploads/media-infra-cdnprobe";
const CDN_STAGE_TIMEOUT_MS = 15_000;
const PURGE_TIMEOUT_MS = 15_000;

export type CdnStage = { stage: string; ok: boolean; code: string; ms: number; detail: string | null };

function redact(e: unknown): string {
  return e instanceof Error ? e.name : "network error";
}

/* ------------------------------------------------------------ status board */

export type CdnCapability = {
  provider: "local" | "r2" | "bunny";
  /** Active STORAGE_MODE provider? */
  active: boolean;
  configured: boolean;
  deliveryHostname: string | null;
  origin: { kind: string; detail: string } | null;
  cachePolicy: string | null;
  purge: { supported: boolean; configured: boolean; note: string };
  lastVerification: { result: string; testedAt: string; write: boolean } | null;
};

export type CdnStatusData = {
  activeProvider: "local" | "r2" | "bunny";
  capabilities: CdnCapability[];
  notes: string[];
};

async function lastCdnVerification(provider: string): Promise<{ result: string; testedAt: string; write: boolean } | null> {
  const row = await db.adminAuditLog.findFirst({
    where: { action: "media.infra.cdn_test", entityId: provider },
    orderBy: { createdAt: "desc" },
    select: { afterJson: true, createdAt: true },
  });
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.afterJson ?? "null");
    if (parsed && typeof parsed === "object" && typeof (parsed as { result?: unknown }).result === "string") {
      const p = parsed as { result: string; write?: boolean };
      return { result: p.result, testedAt: row.createdAt.toISOString(), write: p.write === true };
    }
  } catch {
    /* unparseable legacy row */
  }
  return null;
}

export async function cdnStatus(): Promise<CdnStatusData> {
  const active = activeStorageDriver();
  const [localVer, r2Ver, bunnyVer] = await Promise.all([
    lastCdnVerification("local"),
    lastCdnVerification("r2"),
    lastCdnVerification("bunny"),
  ]);

  const bunnyPurgeConfigured = Boolean((process.env.BUNNY_ACCOUNT_API_KEY ?? "").trim());
  const cfPurgeConfigured =
    Boolean((process.env.CLOUDFLARE_API_TOKEN ?? "").trim()) && Boolean((process.env.CLOUDFLARE_ZONE_ID ?? "").trim());

  const capabilities: CdnCapability[] = [
    {
      provider: "local",
      active: active === "local",
      configured: true,
      deliveryHostname: "/uploads (site-relative — served by this web server)",
      origin: { kind: "filesystem", detail: "The app server serves the managed uploads root statically at /uploads/**" },
      cachePolicy: "public, max-age=31536000, immutable — set by next.config.ts on /uploads/:path*",
      purge: {
        supported: false,
        configured: false,
        note: "No CDN exists for local delivery — nothing to purge (browser caching is immutable-content safe by uuid/hash naming).",
      },
      lastVerification: localVer,
    },
    {
      provider: "r2",
      active: active === "r2",
      configured: providerConfigured("r2"),
      deliveryHostname: providerConfigured("r2") ? providerPublicBase("r2") : null,
      origin: { kind: "s3-bucket", detail: "Cloudflare R2 bucket served through its public custom domain (R2_PUBLIC_BASE_URL)" },
      cachePolicy: "public, max-age=31536000, immutable — stored on every object at upload time (driver-level header)",
      purge: {
        supported: true,
        configured: cfPurgeConfigured,
        note: cfPurgeConfigured
          ? "Targeted purge via the Cloudflare API (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID are set)."
          : "Not configured: set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID (a token with the Zone.Cache Purge permission) to enable targeted purge. The capability is never assumed operational without them.",
      },
      lastVerification: r2Ver,
    },
    {
      provider: "bunny",
      active: active === "bunny",
      configured: providerConfigured("bunny"),
      deliveryHostname: providerConfigured("bunny") ? providerPublicBase("bunny") : null,
      origin: { kind: "pull-zone", detail: "Bunny Storage Zone (native HTTP API) fronted by the connected Pull Zone (BUNNY_CDN_BASE_URL)" },
      cachePolicy:
        "Governed by the Pull Zone console — Bunny's HTTP Storage API does not honor an upload-time Cache-Control header (investigated in Phase 2A). Immutable uuid/hash naming keeps edge caching safe.",
      purge: {
        supported: true,
        configured: bunnyPurgeConfigured,
        note: bunnyPurgeConfigured
          ? "Targeted purge via the Bunny account API (BUNNY_ACCOUNT_API_KEY is set — deliberately separate from the Storage Zone password)."
          : "Not configured: set BUNNY_ACCOUNT_API_KEY (the ACCOUNT-level API key — NOT the Storage Zone password) to enable targeted purge.",
      },
      lastVerification: bunnyVer,
    },
  ];

  const notes = [
    "Purge capability is provider-selected and ASSET-based: the purge URL is constructed from the validated provider hostname plus a registry storage key — administrators never supply arbitrary URLs.",
    "Delivery testing defaults to read-only (a known registered asset); the write probe uploads + verifies + cleans a 1-byte object end-to-end.",
  ];

  return { activeProvider: active, capabilities, notes };
}

/* --------------------------------------------------------- delivery test */

export type CdnTestData = {
  provider: "local" | "r2" | "bunny";
  write: boolean;
  result: string;
  testedAt: string;
  stages: CdnStage[];
  response: { status: number; headers: Record<string, string>; bytes: number | null; url: string } | null;
  notes: string[];
};

const INTERESTING_HEADERS = ["content-type", "cache-control", "age", "server", "etag", "last-modified", "x-cache", "cf-cache-status", "content-length"];

/** The delivery verification test. Stages: config → probe (write-opt-in) →
 *  delivery (HTTP status + cache-header inspection) → cleanup. Local delivery
 *  is verified via disk presence (the serving layer is this same web server
 *  — honestly reported, no self-fetch). */
export async function testCdnDelivery(opts: { provider: "local" | "r2" | "bunny"; write?: boolean }): Promise<CdnTestData> {
  const provider = opts.provider;
  const write = opts.write === true;
  const stages: CdnStage[] = [];
  const notes: string[] = [];
  const t0 = Date.now();
  const stage = (stage: string, ok: boolean, code: string, detail: string | null = null) => {
    stages.push({ stage, ok, code, ms: Date.now() - t0, detail });
  };

  // Stage 1 — configuration.
  if (!providerConfigured(provider)) {
    stage("config", false, "CONFIG_MISSING", "Provider storage/delivery configuration is incomplete — nothing was requested over the network.");
    return { provider, write, result: "CONFIG_MISSING", testedAt: new Date().toISOString(), stages, response: null, notes: ["Nothing was fetched — the provider is not configured."] };
  }
  const base = providerPublicBase(provider);
  stage("config", true, "OK", null);

  if (provider === "local") {
    // Local delivery = this web server's static layer; the test fetches a
    // known registered local asset's bytes from disk (the exact bytes the
    // static layer would serve) — no cross-network CDN exists to probe.
    const asset = await db.mediaAsset.findFirst({
      where: { storageProvider: "local", status: "active" },
      orderBy: { createdAt: "desc" },
      select: { storageKey: true },
    });
    if (!asset) {
      stage("delivery", false, "NO_TEST_OBJECT", "No registered local asset exists to verify delivery with — upload or backfill first.");
      return { provider, write, result: "NO_TEST_OBJECT", testedAt: new Date().toISOString(), stages, response: null, notes: [...notes, "Local delivery is the app server's static layer; verification requires at least one registered asset."] };
    }
    let stat;
    try {
      stat = await statObject("local", asset.storageKey);
    } catch (e) {
      stage("delivery", false, "STAT_ERROR", redact(e));
      return { provider, write, result: "ERROR", testedAt: new Date().toISOString(), stages, response: null, notes };
    }
    if (stat === null) {
      stage("delivery", false, "OBJECT_MISSING", `Registered asset "${asset.storageKey}" is not present on disk (status gap).`);
      return { provider, write, result: "OBJECT_MISSING", testedAt: new Date().toISOString(), stages, response: null, notes };
    }
    stage("delivery", true, "OK", `Disk-verified "${asset.storageKey}" (${stat.bytes} bytes) — the static /uploads layer serves this root.`);
    notes.push(
      "Local delivery verification is disk-presence + the configured immutable Cache-Control header — the serving layer is this same web server (no separate CDN to probe cross-network)."
    );
    return {
      provider,
      write,
      result: "OK",
      testedAt: new Date().toISOString(),
      stages,
      response: { status: 200, headers: { "cache-control": "public, max-age=31536000, immutable (next.config.ts)" }, bytes: stat.bytes, url: `/uploads/${asset.storageKey}` },
      notes,
    };
  }

  // Object-store providers: real CDN fetch through the public origin.
  let probeKey: string | null = null;
  let url: string | null = null;

  if (write) {
    // Stage 2 — write probe (1-byte object, checksummed like every upload).
    probeKey = `${CDN_PROBE_DIR}/probe-${Date.now()}-${Math.random().toString(36).slice(2, 10)}.txt`;
    try {
      await putObject(provider, probeKey, new Uint8Array([32]), "text/plain");
      stage("probe", true, "OK", `1-byte object written to "${probeKey}".`);
    } catch (e) {
      stage("probe", false, "WRITE_FAILED", redact(e));
      return { provider, write, result: "WRITE_FAILED", testedAt: new Date().toISOString(), stages, response: null, notes: [...notes, "The write probe failed before any delivery request — the probe object was NOT created (or its creation is indeterminate; no cleanup is attempted on a failed write)."] };
    }
    url = `${base}/${probeKey}`;
  } else {
    // Read-only: verify delivery of a KNOWN registered asset.
    const asset = await db.mediaAsset.findFirst({
      where: { storageProvider: provider, status: "active" },
      orderBy: { createdAt: "desc" },
      select: { storageKey: true },
    });
    if (asset) {
      url = `${base}/${asset.storageKey}`;
      notes.push(`Delivery tested against the registered asset "${asset.storageKey}" (read-only test — no probe object is created).`);
    } else {
      stage("delivery", false, "NO_TEST_OBJECT", `No registered ${provider} asset exists to verify delivery with — run the provider write probe test or upload first.`);
      return { provider, write, result: "NO_TEST_OBJECT", testedAt: new Date().toISOString(), stages, response: null, notes };
    }
  }

  // Stage 3 — delivery: HTTP status + cache-header inspection.
  let response: CdnTestData["response"] = null;
  try {
    const res = await fetch(url as string, { signal: AbortSignal.timeout(CDN_STAGE_TIMEOUT_MS), headers: { Accept: "*/*" } });
    const headers: Record<string, string> = {};
    for (const name of INTERESTING_HEADERS) {
      const v = res.headers.get(name);
      if (v != null) headers[name] = v.slice(0, 200);
    }
    const buf = await res.arrayBuffer();
    response = { status: res.status, headers, bytes: buf.byteLength, url: url as string };
    if (!res.ok) {
      stage("delivery", false, `HTTP_${res.status}`, `The CDN origin returned HTTP ${res.status} for the test URL.`);
    } else {
      const cc = headers["cache-control"] ?? "none returned";
      const age = headers["age"] ?? "—";
      stage("delivery", true, "OK", `HTTP ${res.status} · ${buf.byteLength} bytes · cache-control: ${cc} · age: ${age}`);
    }
  } catch (e) {
    stage("delivery", false, "UNREACHABLE", redact(e));
  }

  // Stage 4 — cleanup (probe objects only; read-only tests clean nothing).
  if (probeKey) {
    try {
      await deleteObject(provider, probeKey);
      const gone = (await statObject(provider, probeKey)) === null;
      stage("cleanup", gone, gone ? "OK" : "STILL_PRESENT", gone ? "Probe object deleted and verified gone." : "The probe object STILL exists after deletion — investigate.");
    } catch (e) {
      stage("cleanup", false, "DELETE_FAILED", `Probe cleanup failed (${redact(e)}) — the exact key "${probeKey}" is recorded for manual cleanup.`);
    }
  }

  const delivery = stages.find((s) => s.stage === "delivery");
  const cleanup = stages.find((s) => s.stage === "cleanup");
  const failed = stages.some((s) => !s.ok);
  let result: string;
  if (!delivery?.ok) result = delivery?.code.startsWith("HTTP") ? "CDN_HTTP_ERROR" : delivery?.code === "UNREACHABLE" ? "UNREACHABLE" : delivery?.code ?? "ERROR";
  else if (cleanup && !cleanup.ok) result = "PROBE_CLEANUP_FAILED";
  else if (failed) result = "ERROR";
  else result = write ? "OK_WRITE_VERIFIED" : "OK";

  return { provider, write, result, testedAt: new Date().toISOString(), stages, response, notes };
}

/* ------------------------------------------------------------ cache purge */

export type CdnPurgeData = {
  provider: "r2" | "bunny";
  purgedUrls: string[];
  outcome: "completed" | "failed";
  detail: string;
};

/**
 * Targeted cache purge for ONE registry asset. The URL list is derived from
 * the asset's provider + storage key + the validated configured hostname —
 * arbitrary administrator-supplied URLs are structurally impossible here.
 */
export async function purgeAssetCdn(assetId: string): Promise<CdnPurgeData> {
  const asset = await db.mediaAsset.findUnique({ where: { id: assetId } });
  if (!asset) throw new ApiError(404, "NOT_FOUND", "Asset not found in the registry");
  if (asset.storageProvider !== "bunny" && asset.storageProvider !== "r2") {
    throw new ApiError(409, "NO_CDN", `Provider "${asset.storageProvider}" has no CDN cache to purge (local delivery is the web server's static layer).`);
  }
  if (!providerConfigured(asset.storageProvider)) {
    throw new ApiError(409, "PROVIDER_NOT_CONFIGURED", `The ${asset.storageProvider} provider is not configured — purge is unavailable.`);
  }
  const url = publicUrlFor(asset.storageProvider, asset.storageKey);

  if (asset.storageProvider === "bunny") {
    const key = (process.env.BUNNY_ACCOUNT_API_KEY ?? "").trim();
    if (!key) {
      throw new ApiError(
        409,
        "PURGE_NOT_CONFIGURED",
        "Bunny cache purge requires BUNNY_ACCOUNT_API_KEY (the ACCOUNT-level API key — deliberately separate from the Storage Zone password; see .env.example)"
      );
    }
    let res: Response;
    try {
      res = await fetch("https://api.bunny.net/purge", {
        method: "POST",
        headers: { AccessKey: key, "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
        signal: AbortSignal.timeout(PURGE_TIMEOUT_MS),
      });
    } catch (e) {
      return { provider: "bunny", purgedUrls: [url], outcome: "failed", detail: `Bunny purge request failed (${redact(e)}) — nothing was purged.` };
    }
    if (!res.ok) {
      const status = res.status;
      const hint =
        status === 401
          ? "Authentication failed — BUNNY_ACCOUNT_API_KEY appears to be wrong (it must be the ACCOUNT API key, not the Storage Zone password)"
          : status === 400
            ? "The purge request was rejected — the URL may be outside the Pull Zone's configured hostname"
            : `Bunny purge API returned HTTP ${status}`;
      return { provider: "bunny", purgedUrls: [url], outcome: "failed", detail: hint };
    }
    return { provider: "bunny", purgedUrls: [url], outcome: "completed", detail: `Bunny purge accepted for the asset's Pull Zone URL.` };
  }

  // Cloudflare (r2 delivery).
  const token = (process.env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const zone = (process.env.CLOUDFLARE_ZONE_ID ?? "").trim();
  if (!token || !zone) {
    throw new ApiError(
      409,
      "PURGE_NOT_CONFIGURED",
      "Cloudflare cache purge requires CLOUDFLARE_API_TOKEN + CLOUDFLARE_ZONE_ID (set together — a token with the Zone.Cache Purge permission)"
    );
  }
  let res: Response;
  try {
    res = await fetch(`https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ files: [url] }),
      signal: AbortSignal.timeout(PURGE_TIMEOUT_MS),
    });
  } catch (e) {
    return { provider: "r2", purgedUrls: [url], outcome: "failed", detail: `Cloudflare purge request failed (${redact(e)}) — nothing was purged.` };
  }
  const bodyText = await res.text().catch(() => "");
  if (res.status === 401) {
    return { provider: "r2", purgedUrls: [url], outcome: "failed", detail: "Cloudflare rejected the API token (HTTP 401) — check CLOUDFLARE_API_TOKEN." };
  }
  let success = false;
  try {
    success = JSON.parse(bodyText)?.success === true;
  } catch {
    /* unparseable */
  }
  if (!res.ok || !success) {
    return { provider: "r2", purgedUrls: [url], outcome: "failed", detail: `Cloudflare purge returned HTTP ${res.status} — nothing was purged.` };
  }
  return { provider: "r2", purgedUrls: [url], outcome: "completed", detail: "Cloudflare purge accepted for the asset's public URL." };
}
