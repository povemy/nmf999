// ============================================================================
// src/lib/media/provider-test.ts — Phase 0 provider connection testing.
// ----------------------------------------------------------------------------
// SERVER-ONLY. Follows the GitHub connection-test architecture
// (src/lib/update-center/github-connection.ts): fixed trusted endpoints,
// staged probes, AbortController-style timeouts, classified result codes,
// redacted network errors (e.name only — never raw messages that could leak
// headers), and NO persistence (the MediaProviderTest table belongs to a
// later authorized phase — the audit log carries the outcome summary).
//
// Safety contract (Phase 0):
//   • Default test is READ-ONLY: one signed HEAD against the bucket. Nothing
//     is created anywhere.
//   • The optional write probe (explicit opt-in only) PUTs a 1-byte object
//     under uploads/media-infra-probe/ and DELETEs it immediately. It is
//     audited and its exact key is reported in the response, so a leftover
//     (delete failure) is loud, named and removable — never silent.
//   • Credentials are read from env, used for signing only, and NEVER appear
//     in any response, note, or stage detail.
//
// PHASE 2A (2026-12-20) adds testBunnyProvider — the Bunny staged
// verification (spec §8): config → read-only authenticated Storage API
// listing → opt-in write probe (PUT 1 byte, storage GET retrieval) → CDN
// delivery verification through the Pull Zone (only after a successful
// write probe) → exact-key cleanup with post-delete verification. Same
// conventions: 12 s per operation, redacted network errors, no secrets in
// any stage detail, no general deletion surface (the probe deletes ONLY
// the exact key this test generated).
// ============================================================================

import { AwsClient } from "aws4fetch";
import { bunnyRegionCode, BUNNY_REGION_HOSTS } from "@/lib/storage/bunny";

export type ProviderTestStage = {
  stage: "config" | "auth" | "write" | "retrieve" | "cdn" | "delete";
  ok: boolean;
  code: string;
  ms: number;
  detail: string | null;
};

export type ProviderTestResult =
  | "OK"
  | "OK_WRITE_VERIFIED"
  | "OK_CDN_VERIFIED"
  | "CONFIG_MISSING"
  | "UNREACHABLE"
  | "AUTH_FAILED"
  | "AUTH_FORBIDDEN"
  | "BUCKET_NOT_FOUND"
  | "HTTP_ERROR"
  | "WRITE_FAILED"
  | "PROBE_DELETE_FAILED"
  | "CDN_UNVERIFIED"
  | "ERROR";

export type ProviderTestData = {
  provider: "r2" | "bunny";
  write: boolean;
  result: ProviderTestResult;
  testedAt: string;
  stages: ProviderTestStage[];
  notes: string[];
};

const STAGE_TIMEOUT_MS = 10_000;
const BUNNY_STAGE_TIMEOUT_MS = 12_000;
const PROBE_PREFIX = "uploads/media-infra-probe";

function redactNetworkError(e: unknown): string {
  // Only the error NAME (TimeoutError / AbortError / TypeError-DNS…) is
  // actionable and safe; messages can embed URLs with signed query params.
  return e instanceof Error ? e.name : "NetworkError";
}

function r2Creds(): { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string } {
  return {
    accountId: (process.env.R2_ACCOUNT_ID ?? "").trim(),
    accessKeyId: (process.env.R2_ACCESS_KEY_ID ?? "").trim(),
    secretAccessKey: (process.env.R2_SECRET_ACCESS_KEY ?? "").trim(),
    bucket: (process.env.R2_BUCKET ?? "").trim(),
  };
}

/**
 * Test the Cloudflare R2 provider. Read-only by default; `write: true` adds
 * the explicit PUT+DELETE probe. Never throws — every failure is a
 * classified stage + result so the admin UI can render it.
 */
export async function testR2Provider(opts: { write: boolean }): Promise<ProviderTestData> {
  const stages: ProviderTestStage[] = [];
  const notes: string[] = [];
  const testedAt = new Date().toISOString();

  // ---- Stage 1: configuration presence (names only — never values) -------
  const creds = r2Creds();
  const missing: string[] = [];
  if (!creds.accountId) missing.push("R2_ACCOUNT_ID");
  if (!creds.accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!creds.secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (!creds.bucket) missing.push("R2_BUCKET");
  const configOk = missing.length === 0;
  stages.push({
    stage: "config",
    ok: configOk,
    code: configOk ? "OK" : "CONFIG_MISSING",
    ms: 0,
    detail: configOk ? "All five R2_* env vars present" : `Missing env vars: ${missing.join(", ")}`,
  });
  if (!configOk) {
    notes.push("Set the missing R2_* server env vars before testing (values are never exposed here).");
    return { provider: "r2", write: opts.write, result: "CONFIG_MISSING", testedAt, stages, notes };
  }

  // ---- Stage 2: signed HEAD against the bucket (read-only, non-destructive)
  const endpointBase = `https://${creds.accountId}.r2.cloudflarestorage.com`;
  const bucketUrl = `${endpointBase}/${creds.bucket}`;
  const client = new AwsClient({ accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey });

  let authCode = "ERROR";
  let authOk = false;
  let authDetail: string | null = null;
  const t0 = Date.now();
  try {
    const res = await client.fetch(bucketUrl, { method: "HEAD", signal: AbortSignal.timeout(STAGE_TIMEOUT_MS) });
    authCode = res.status === 200 ? "OK" : `HTTP_${res.status}`;
    authOk = res.status === 200;
    if (res.status === 403) {
      authDetail = "403 — invalid credentials OR no access to this bucket (R2 does not distinguish)";
    } else if (res.status === 404) {
      authDetail = "404 — bucket not found for this account";
    } else if (!authOk) {
      authDetail = `Endpoint responded HTTP ${res.status}`;
    }
  } catch (e) {
    authCode = "UNREACHABLE";
    authDetail = `${redactNetworkError(e)} within ${STAGE_TIMEOUT_MS / 1000}s (DNS/network/TLS)`;
  }
  const authMs = Date.now() - t0;
  stages.push({ stage: "auth", ok: authOk, code: authCode, ms: authMs, detail: authDetail });

  if (!authOk) {
    const result: ProviderTestResult =
      authCode === "UNREACHABLE" ? "UNREACHABLE" : authCode === "HTTP_403" ? "AUTH_FAILED" : authCode === "HTTP_404" ? "BUCKET_NOT_FOUND" : "HTTP_ERROR";
    notes.push("Only bucket reachability/authentication was tested — no write permissions were exercised.");
    return { provider: "r2", write: opts.write, result, testedAt, stages, notes };
  }

  // ---- Stage 3 (opt-in): write probe (1-byte PUT + immediate DELETE) -------
  if (!opts.write) {
    notes.push("Write path unverified (read-only test) — rerun with the write probe to verify PutObject/DeleteObject.");
    return { provider: "r2", write: false, result: "OK", testedAt, stages, notes };
  }

  const probeKey = `${PROBE_PREFIX}/probe-${crypto.randomUUID()}.txt`;
  const probeUrl = `${bucketUrl}/${probeKey}`;

  // PUT a single byte ("ok") — never a real asset, in the probe prefix.
  let putOk = false;
  let putCode = "ERROR";
  let putDetail: string | null = null;
  const t1 = Date.now();
  try {
    const res = await client.fetch(probeUrl, {
      method: "PUT",
      body: new Uint8Array([0x6f]), // "o"
      headers: { "Content-Type": "text/plain" },
      signal: AbortSignal.timeout(STAGE_TIMEOUT_MS),
    });
    putOk = res.status === 200 || res.status === 201;
    putCode = putOk ? "OK" : `HTTP_${res.status}`;
    if (!putOk) putDetail = `PutObject responded HTTP ${res.status}`;
  } catch (e) {
    putCode = "UNREACHABLE";
    putDetail = `${redactNetworkError(e)} during PutObject`;
  }
  stages.push({ stage: "write", ok: putOk, code: putCode, ms: Date.now() - t1, detail: putDetail });

  if (!putOk) {
    notes.push("No object was left behind (the PUT itself failed).");
    return { provider: "r2", write: true, result: "WRITE_FAILED", testedAt, stages, notes };
  }

  // DELETE the probe immediately — the roundtrip leaves nothing behind.
  let delOk = false;
  let delCode = "ERROR";
  let delDetail: string | null = null;
  const t2 = Date.now();
  try {
    const res = await client.fetch(probeUrl, { method: "DELETE", signal: AbortSignal.timeout(STAGE_TIMEOUT_MS) });
    delOk = res.status === 204 || res.status === 200;
    delCode = delOk ? "OK" : `HTTP_${res.status}`;
    if (!delOk) delDetail = `DeleteObject responded HTTP ${res.status}`;
  } catch (e) {
    delCode = "UNREACHABLE";
    delDetail = `${redactNetworkError(e)} during DeleteObject`;
  }
  stages.push({ stage: "delete", ok: delOk, code: delCode, ms: Date.now() - t2, detail: delDetail });

  if (!delOk) {
    // Loud, named, removable — the operator knows the exact key.
    notes.push(`The 1-byte probe object could NOT be deleted — remove bucket object "${probeKey}" manually.`);
    return { provider: "r2", write: true, result: "PROBE_DELETE_FAILED", testedAt, stages, notes };
  }

  notes.push("Read + write + delete verified; the probe object was deleted (nothing was left behind).");
  return { provider: "r2", write: true, result: "OK_WRITE_VERIFIED", testedAt, stages, notes };
}

/* ========================================================================== */
/* PHASE 2A — Bunny.net staged connection test (spec §8).                       */
/* ========================================================================== */

function bunnyCreds(): { zone: string; password: string; regionRaw: string; cdnBase: string } {
  return {
    zone: (process.env.BUNNY_STORAGE_ZONE ?? "").trim(),
    password: (process.env.BUNNY_STORAGE_PASSWORD ?? "").trim(),
    regionRaw: (process.env.BUNNY_STORAGE_REGION ?? "").trim().toLowerCase(),
    cdnBase: (process.env.BUNNY_CDN_BASE_URL ?? "").trim().replace(/\/+$/, ""),
  };
}

/**
 * Test the Bunny.net Storage provider — staged (spec §8):
 *   STAGE 1 config    — env presence + region inside the fixed table + CDN
 *                       URL https shape (names only, never values).
 *   STAGE 2 auth      — READ-ONLY authenticated GET directory listing of the
 *                       zone root (Bunny's documented JSON listing). Nothing
 *                       is created.
 *   STAGE 3 write     — opt-in only: PUT a 1-byte probe object under
 *                       uploads/media-infra-probe/, then GET it back through
 *                       the Storage API (byte-verified retrieval).
 *   STAGE 4 cdn       — after a successful write probe ONLY: GET the probe
 *                       through the configured Pull Zone URL. Storage success
 *                       alone NEVER qualifies as CDN delivery.
 *   STAGE 5 delete    — DELETE the exact probe key + a verifying GET that
 *                       must 404. Deletion outside the exact generated probe
 *                       key is structurally impossible.
 * Never throws — every failure is a classified stage + result.
 */
export async function testBunnyProvider(opts: { write: boolean }): Promise<ProviderTestData> {
  const stages: ProviderTestStage[] = [];
  const notes: string[] = [];
  const testedAt = new Date().toISOString();

  // ---- STAGE 1: configuration (names only — never values) -------------------
  const creds = bunnyCreds();
  const missing: string[] = [];
  if (!creds.zone) missing.push("BUNNY_STORAGE_ZONE");
  if (!creds.password) missing.push("BUNNY_STORAGE_PASSWORD");
  if (!creds.regionRaw) missing.push("BUNNY_STORAGE_REGION");
  if (!creds.cdnBase) missing.push("BUNNY_CDN_BASE_URL");
  const region = bunnyRegionCode(creds.regionRaw);
  const regionValid = Boolean(creds.regionRaw) && region !== null;
  const cdnHttps = /^https:\/\//i.test(creds.cdnBase);
  let configDetail: string | null = null;
  if (missing.length > 0) {
    configDetail = `Missing env vars: ${missing.join(", ")}`;
  } else if (!regionValid) {
    configDetail = `BUNNY_STORAGE_REGION "${creds.regionRaw}" is not a supported region code`;
  } else if (!cdnHttps) {
    configDetail = "BUNNY_CDN_BASE_URL must be an absolute https origin (the Pull Zone hostname)";
  }
  const configOk = missing.length === 0 && regionValid && cdnHttps;
  stages.push({
    stage: "config",
    ok: configOk,
    code: configOk ? "OK" : missing.length > 0 ? "CONFIG_MISSING" : "CONFIG_INVALID",
    ms: 0,
    detail: configOk ? `Region ${region} → endpoint host ${BUNNY_REGION_HOSTS[region as string]}` : configDetail,
  });
  if (!configOk) {
    notes.push("Set the missing/invalid BUNNY_* server env vars before testing (values are never exposed here).");
    return { provider: "bunny", write: opts.write, result: "CONFIG_MISSING", testedAt, stages, notes };
  }

  // ---- STAGE 2: read-only authenticated zone listing -----------------------
  const endpointBase = `https://${BUNNY_REGION_HOSTS[region as string]}`;
  const zoneRootUrl = `${endpointBase}/${creds.zone}/`;
  const authHeaders: Record<string, string> = {
    AccessKey: creds.password,
    Accept: "application/json",
  };

  let authCode = "ERROR";
  let authOk = false;
  let authDetail: string | null = null;
  const t0 = Date.now();
  try {
    const res = await fetch(zoneRootUrl, { method: "GET", headers: authHeaders, signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS) });
    authCode = res.status === 200 ? "OK" : `HTTP_${res.status}`;
    authOk = res.status === 200;
    if (res.status === 401) {
      authDetail = "401 — wrong Storage Zone password (the ZONE password, not the global account API key) or wrong zone name";
    } else if (res.status === 404) {
      authDetail = "404 — Storage Zone not found on this region host (check zone name + BUNNY_STORAGE_REGION)";
    } else if (!authOk) {
      authDetail = `Storage API responded HTTP ${res.status}`;
    }
  } catch (e) {
    authCode = "UNREACHABLE";
    authDetail = `${redactNetworkError(e)} within ${BUNNY_STAGE_TIMEOUT_MS / 1000}s (DNS/network/TLS)`;
  }
  stages.push({ stage: "auth", ok: authOk, code: authCode, ms: Date.now() - t0, detail: authDetail });

  if (!authOk) {
    const result: ProviderTestResult =
      authCode === "UNREACHABLE" ? "UNREACHABLE" : authCode === "HTTP_401" ? "AUTH_FAILED" : authCode === "HTTP_404" ? "BUCKET_NOT_FOUND" : "HTTP_ERROR";
    notes.push("Only Storage API reachability/authentication was tested — no write or CDN path was exercised.");
    return { provider: "bunny", write: opts.write, result, testedAt, stages, notes };
  }

  // ---- STAGE 3 (opt-in): write probe (1-byte PUT + storage retrieval) -------
  if (!opts.write) {
    notes.push("Write path unverified (read-only test) — rerun with the write probe to verify upload/retrieval/cleanup and CDN delivery.");
    return { provider: "bunny", write: false, result: "OK", testedAt, stages, notes };
  }

  const probeKey = `${PROBE_PREFIX}/probe-${crypto.randomUUID()}.txt`;
  const probeObjectUrl = `${endpointBase}/${creds.zone}/${probeKey}`;
  const probeBody = "o"; // one byte

  let putOk = false;
  let putCode = "ERROR";
  let putDetail: string | null = null;
  const t1 = Date.now();
  try {
    const res = await fetch(probeObjectUrl, {
      method: "PUT",
      body: probeBody,
      headers: { AccessKey: creds.password, "Content-Type": "text/plain" },
      signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS),
    });
    putOk = res.status === 201 || res.status === 200; // 201 = documented success
    putCode = putOk ? "OK" : `HTTP_${res.status}`;
    if (!putOk) putDetail = `Upload responded HTTP ${res.status}`;
  } catch (e) {
    putCode = "UNREACHABLE";
    putDetail = `${redactNetworkError(e)} during upload`;
  }
  stages.push({ stage: "write", ok: putOk, code: putCode, ms: Date.now() - t1, detail: putDetail });

  if (!putOk) {
    notes.push("No object was left behind (the upload itself failed).");
    return { provider: "bunny", write: true, result: "WRITE_FAILED", testedAt, stages, notes };
  }

  // Retrieve through the Storage API — byte-verified (the "verify the object
  // can be retrieved" step; also proves the checksum'd PUT round-trips).
  let getOk = false;
  let getCode = "ERROR";
  let getDetail: string | null = null;
  const t2 = Date.now();
  try {
    const res = await fetch(probeObjectUrl, {
      method: "GET",
      headers: { AccessKey: creds.password },
      signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS),
    });
    getOk = res.status === 200 && (await res.text()) === probeBody;
    getCode = res.status === 200 ? (getOk ? "OK" : "BYTE_MISMATCH") : `HTTP_${res.status}`;
    if (!getOk) getDetail = res.status === 200 ? "Object content mismatch after upload" : `Retrieval responded HTTP ${res.status}`;
  } catch (e) {
    getCode = "UNREACHABLE";
    getDetail = `${redactNetworkError(e)} during retrieval`;
  }
  stages.push({ stage: "retrieve", ok: getOk, code: getCode, ms: Date.now() - t2, detail: getDetail });

  if (!getOk) {
    notes.push(`The 1-byte probe object could NOT be read back — remove zone object "${probeKey}" manually if it exists.`);
    return { provider: "bunny", write: true, result: "WRITE_FAILED", testedAt, stages, notes };
  }

  // ---- STAGE 4: CDN delivery (only after a successful write probe) ---------
  // A successful Storage API upload NEVER qualifies as CDN delivery — the
  // probe object must be retrievable through the configured Pull Zone too.
  const cdnProbeUrl = `${creds.cdnBase}/${probeKey}`;
  let cdnOk = false;
  let cdnCode = "ERROR";
  let cdnDetail: string | null = null;
  const t3 = Date.now();
  try {
    const res = await fetch(cdnProbeUrl, { method: "GET", signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS) });
    cdnOk = res.status === 200 && (await res.text()) === probeBody;
    cdnCode = res.status === 200 ? (cdnOk ? "OK" : "BYTE_MISMATCH") : `HTTP_${res.status}`;
    if (!cdnOk) cdnDetail = res.status === 200 ? "CDN-returned content mismatch" : `Pull Zone responded HTTP ${res.status} (zone not linked / not yet propagated)`;
  } catch (e) {
    cdnCode = "UNREACHABLE";
    cdnDetail = `${redactNetworkError(e)} during CDN fetch`;
  }
  stages.push({ stage: "cdn", ok: cdnOk, code: cdnCode, ms: Date.now() - t3, detail: cdnDetail });

  // ---- STAGE 5: exact-key cleanup + verified deletion -----------------------
  let delOk = false;
  let delCode = "ERROR";
  let delDetail: string | null = null;
  const t4 = Date.now();
  try {
    const res = await fetch(probeObjectUrl, {
      method: "DELETE",
      headers: { AccessKey: creds.password },
      signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS),
    });
    delOk = res.status === 200 || res.status === 201 || res.status === 204;
    delCode = delOk ? "OK" : `HTTP_${res.status}`;
    if (!delOk) delDetail = `Delete responded HTTP ${res.status}`;
  } catch (e) {
    delCode = "UNREACHABLE";
    delDetail = `${redactNetworkError(e)} during delete`;
  }

  // Cleanup verification: a follow-up storage GET must 404 — the object is
  // really gone, not just "delete accepted".
  if (delOk) {
    try {
      const res = await fetch(probeObjectUrl, {
        method: "GET",
        headers: { AccessKey: creds.password },
        signal: AbortSignal.timeout(BUNNY_STAGE_TIMEOUT_MS),
      });
      if (res.status !== 404) {
        delOk = false;
        delCode = "STILL_PRESENT";
        delDetail = `Post-delete verification GET responded HTTP ${res.status} — object still present`;
      }
    } catch (e) {
      delOk = false;
      delCode = "UNVERIFIABLE";
      delDetail = `${redactNetworkError(e)} during post-delete verification`;
    }
  }
  stages.push({ stage: "delete", ok: delOk, code: delCode, ms: Date.now() - t4, detail: delDetail });

  if (!delOk) {
    notes.push(`The 1-byte probe object could NOT be deleted — remove zone object "${probeKey}" manually (it contains no sensitive data).`);
    return {
      provider: "bunny",
      write: true,
      result: "PROBE_DELETE_FAILED",
      testedAt,
      stages,
      notes: cdnOk ? [...notes, "CDN delivery itself was verified before the failed cleanup."] : notes,
    };
  }

  if (cdnOk) {
    notes.push("Storage upload + retrieval + CDN delivery + cleanup verified; the probe object was deleted (nothing was left behind).");
    return { provider: "bunny", write: true, result: "OK_CDN_VERIFIED", testedAt, stages, notes };
  }
  notes.push(
    cdnCode === "UNREACHABLE"
      ? "Storage is writable but the Pull Zone could not be reached — CDN delivery UNVERIFIED (never report media delivery as operational in this state)."
      : `Storage is writable but the probe was not retrievable through the Pull Zone (${cdnCode}) — CDN delivery UNVERIFIED.`
  );
  return { provider: "bunny", write: true, result: "CDN_UNVERIFIED", testedAt, stages, notes };
}

/** Most recent audited provider-test outcome per provider (null = never
 *  tested). Reads AdminAuditLog rows written by the providers/test route —
 *  the honest "last connection-test result" for the admin cards with ZERO
 *  new persistence surfaces (Phase 0 boundary: no MediaProviderTest table).
 *  Server-only Prisma access happens lazily so importing this module for
 *  pure env snapshots stays light. */
export async function lastProviderTestResults(
  providers: ("r2" | "bunny")[]
): Promise<Record<string, { result: string; testedAt: string; write: boolean } | null>> {
  const out: Record<string, { result: string; testedAt: string; write: boolean } | null> = {};
  for (const provider of providers) out[provider] = null;
  try {
    const { db } = await import("@/lib/db");
    for (const provider of providers) {
      const row = await db.adminAuditLog.findFirst({
        where: { action: "media.infra.provider_test", entityId: provider },
        orderBy: { createdAt: "desc" },
        select: { afterJson: true, createdAt: true },
      });
      if (!row) continue;
      let result: string | null = null;
      let write = false;
      try {
        const parsed = JSON.parse(row.afterJson ?? "{}") as { result?: string; write?: boolean };
        result = typeof parsed.result === "string" ? parsed.result : null;
        write = parsed.write === true;
      } catch {
        /* malformed legacy row → still show the timestamp, no result */
      }
      out[provider] = { result: result ?? "UNKNOWN", testedAt: row.createdAt.toISOString(), write };
    }
  } catch {
    /* audit log unreadable — the cards honestly show "never tested" */
  }
  return out;
}
