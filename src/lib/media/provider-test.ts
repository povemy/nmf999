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
// ============================================================================

import { AwsClient } from "aws4fetch";

export type ProviderTestStage = {
  stage: "config" | "auth" | "write" | "delete";
  ok: boolean;
  code: string;
  ms: number;
  detail: string | null;
};

export type ProviderTestResult =
  | "OK"
  | "OK_WRITE_VERIFIED"
  | "CONFIG_MISSING"
  | "UNREACHABLE"
  | "AUTH_FAILED"
  | "AUTH_FORBIDDEN"
  | "BUCKET_NOT_FOUND"
  | "HTTP_ERROR"
  | "WRITE_FAILED"
  | "PROBE_DELETE_FAILED"
  | "ERROR";

export type ProviderTestData = {
  provider: "r2";
  write: boolean;
  result: ProviderTestResult;
  testedAt: string;
  stages: ProviderTestStage[];
  notes: string[];
};

const STAGE_TIMEOUT_MS = 10_000;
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
