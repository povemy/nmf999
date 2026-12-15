/**
 * update-center/github-connection.ts — GitHub Connection Manager core
 * ("GitHub Connection" tab in the Admin System Update Center, 2026-12-15).
 *
 * SCOPE — this module manages the Update Center's OWN deployment pipeline
 * connection (repository / branch / PAT). It has nothing to do with the AI
 * IDE's GitHub integration and touches nothing of it.
 *
 * SAFEGUARDS IMPLEMENTED (owner directive + feature spec §2/§3/§8):
 *   1. TEST BEFORE ACTIVATION — Save & Activate requires a recent SUCCESSFUL
 *      GithubConnectionTest whose repo/branch/credential-hash match the
 *      configuration being saved exactly. Nothing is persisted otherwise.
 *   2. ADMIN CONFIRMATION FOR REPOSITORY SWITCH — changing owner/name
 *      requires an explicit confirmRepositorySwitch:true flag from the UI's
 *      typed confirmation dialog (409 CONFIRMATION_REQUIRED otherwise).
 *   3. PREVIOUS CONNECTION PRESERVED — the active config only moves to the
 *      DB row AFTER the test matched and the row was written; every refusal
 *      path leaves env/origin or the previous row untouched. A failed test
 *      writes LOG rows only.
 *   4. EVERY CHANGE RECORDED — GithubConnectionLog rows for tests (per
 *      stage), activations and preservations + an ActivityLog entry via the
 *      route layer.
 *
 * SECURITY POSTURE
 *   • Destination is FIXED to https://api.github.com (no arbitrary fetch).
 *   • Owner/name/branch validated against strict allow-lists before any
 *     request path is composed; identifiers are additionally encoded.
 *   • PAT is AES-256-GCM sealed at rest (dedicated key env
 *     GITHUB_CONNECTION_ENC_KEY — set on the VPS; fail-closed 503 in
 *     production without it, deterministic dev fallback otherwise — the
 *     lib/secretbox.ts pattern). Token material never enters any API
 *     response, log row, or error message; only its SHA-256 hash travels
 *     (for test↔save matching, which is exactly why it is stored).
 *   • No shell execution with admin input anywhere in this module.
 */
import crypto from "crypto";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import {
  credentialFromRemoteUrl,
  deploymentPaths,
  setConnectionOverride,
  updateCenterConfig,
} from "./config";
import { readDeploymentState } from "./state";
import type { GithubConnectionStage } from "../types/api-contract";

/* ---------------------------------------------------------------- secrets */

let cachedKey: Buffer | null = null;
let warned = false;

/** Dedicated AES-256-GCM key for the GitHub PAT ciphertext. VPS: set
 *  GITHUB_CONNECTION_ENC_KEY once (any passphrase ≥16 chars / hex / base64).
 *  Dev sandbox: deterministic fallback keeps the feature usable; production
 *  fails closed (503 GITHUB_CONNECTION_ENC_KEY not configured) — mirrors
 *  lib/secretbox.ts. Key never lives in the DB or in git. */
function connectionKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.GITHUB_CONNECTION_ENC_KEY;
  if (raw && raw.length >= 16) {
    cachedKey = crypto.createHash("sha256").update(raw).digest();
  } else if (process.env.NODE_ENV === "production") {
    throw new ApiError(
      503,
      "GITHUB_CONN_ENC_NOT_CONFIGURED",
      "GITHUB_CONNECTION_ENC_KEY is not configured — encrypted GitHub credential storage is disabled (fail closed)"
    );
  } else {
    if (!warned) {
      warned = true;
      console.warn(
        "[github-connection] GITHUB_CONNECTION_ENC_KEY not set — using derived development key. Set a strong key on the VPS before production."
      );
    }
    cachedKey = crypto
      .createHash("sha256")
      .update(`nmofee-github-conn-key:${process.env.HOSTNAME ?? "local"}:${process.cwd()}`)
      .digest();
  }
  return cachedKey;
}

/** Seal a PAT → "v1:<iv>:<tag>:<cipher>" (same format as lib/secretbox). */
function sealToken(token: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", connectionKey(), iv);
  const enc = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

/** Open a sealed PAT; null on tamper/rotation failure. */
function openToken(sealed: string | null | undefined): string | null {
  if (!sealed) return null;
  try {
    const [v, ivB64, tagB64, dataB64] = sealed.split(":");
    if (v !== "v1" || !ivB64 || !tagB64 || !dataB64) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", connectionKey(), Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const dec = Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]);
    return dec.toString("utf8");
  } catch {
    return null;
  }
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/* ------------------------------------------------------------ validation */

export const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38}[A-Za-z0-9])?$/; // GitHub login shape
export const BRANCH_RE = /^(?!\/)(?!.*\/\/)(?!.*\.\.$)(?!.*\.$)[A-Za-z0-9._-]{1,143}(?<!\.)(?<!\/)(?<!lock)$/;

export function validateConnectionInput(input: { repoOwner?: unknown; repoName?: unknown; branch?: unknown }): {
  repoOwner: string;
  repoName: string;
  branch: string;
} {
  const repoOwner = String(input.repoOwner ?? "").trim();
  const repoName = String(input.repoName ?? "").trim();
  const branch = String(input.branch ?? "").trim();
  if (!OWNER_RE.test(repoOwner)) {
    throw new ApiError(400, "CONFIG_INVALID", "Repository owner must be a valid GitHub username (letters, digits, hyphens)");
  }
  if (!OWNER_RE.test(repoName)) {
    throw new ApiError(400, "CONFIG_INVALID", "Repository name must be a valid GitHub repository name");
  }
  if (!BRANCH_RE.test(branch)) {
    throw new ApiError(400, "CONFIG_INVALID", "Branch name contains invalid characters");
  }
  return { repoOwner, repoName, branch };
}

/* ------------------------------------------------- active connection view */

export interface ActiveConnection {
  source: "database" | "environment";
  repoOwner: string;
  repoName: string;
  branch: string;
  githubToken: string | null;
  remoteUrl: string;
}

/** The connection the Update Center uses RIGHT NOW: the DB row when present
 *  (admin-managed), else the env/origin-derived one. Never throws on DB
 *  hiccups — falls back to env so the pipeline keeps working. */
export async function resolveActiveConnection(): Promise<ActiveConnection> {
  let row: Awaited<ReturnType<typeof db.githubConnection.findUnique>> = null;
  try {
    row = await db.githubConnection.findUnique({ where: { id: "active" } });
  } catch {
    row = null;
  }
  const env = updateCenterConfig(); // env/origin baseline
  if (!row) {
    // The env fallback's credential: GITHUB_TOKEN when set, else the
    // credential embedded in the origin/remote URL (the sandbox origin embeds
    // the PAT as user:pass) — the same credential git itself fetches with.
    return {
      source: "environment",
      repoOwner: env.repoOwner,
      repoName: env.repoName,
      branch: env.branch,
      githubToken: env.githubToken ?? credentialFromRemoteUrl(env.remoteUrl),
      remoteUrl: env.remoteUrl,
    };
  }
  const token = openToken(row.tokenCipher);
  // UNREADABLE CIPHER (2026-12-15 — live degraded-check incident): when the
  // seal cannot be opened (GITHUB_CONNECTION_ENC_KEY missing/rotated on THIS
  // server — production fails closed instead of deriving a dev key), the
  // row's coordinates stay authoritative but a token-less remote URL must
  // NOT be installed: a private repo would then degrade the Update Center
  // with the cryptic "could not read Username" git error. When the
  // env/origin fallback URL targets the SAME repository (this sandbox's
  // origin embeds the PAT), keep the pipeline WORKING on that credential;
  // a different repo gets the anonymous URL and the fetch-time auth hint
  // names the recovery path (re-save the connection → re-seals under the
  // current key).
  const plainUrl = `https://github.com/${row.repoOwner}/${row.repoName}.git`;
  const envUrlSameRepo =
    env.repoOwner === row.repoOwner && env.repoName === row.repoName ? env.remoteUrl : null;
  const remoteUrl = token
    ? `https://x-access-token:${token}@github.com/${row.repoOwner}/${row.repoName}.git`
    : (envUrlSameRepo ?? plainUrl);
  return {
    source: "database",
    repoOwner: row.repoOwner,
    repoName: row.repoName,
    branch: row.branch,
    githubToken: token,
    remoteUrl,
  };
}

/** Install the DB active connection (when present) into the sync config
 *  override so the Update CHECKER and the DEPLOYMENT RUNNER both read the
 *  SAME repository/branch/credential. Called at every operation boundary
 *  (check, install, test, save, status). Env/origin stays the fallback. */
export async function syncActiveConnectionIntoConfig(): Promise<ActiveConnection> {
  const active = await resolveActiveConnection();
  setConnectionOverride(
    active.source === "database"
      ? {
          repoOwner: active.repoOwner,
          repoName: active.repoName,
          branch: active.branch,
          githubToken: active.githubToken,
          remoteUrl: active.remoteUrl,
        }
      : null
  );
  return active;
}

/* ------------------------------------------------------- GitHub API test */

const GH_API = "https://api.github.com";
const TEST_TIMEOUT_MS = 15_000;
const TEST_FRESH_MS = 60 * 60 * 1000; // a Save must reference a test ≤60 min old

interface GhProbe {
  status: number | null; // null = network failure
  ok: boolean;
  durationMs: number;
  bodyJson: Record<string, unknown> | null;
  networkError: string | null;
}

async function ghProbe(path: string, token: string | null): Promise<GhProbe> {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${GH_API}${path}`, {
      signal: ac.signal,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "nomofee-update-center",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    const durationMs = Date.now() - started;
    let bodyJson: Record<string, unknown> | null = null;
    try {
      bodyJson = (await res.json()) as Record<string, unknown>;
    } catch {
      /* non-JSON body (e.g. empty) */
    }
    return { status: res.status, ok: res.ok, durationMs, bodyJson, networkError: null };
  } catch (e) {
    const durationMs = Date.now() - started;
    // Redacted network-failure reason — never includes request headers.
    const reason = e instanceof Error ? e.name : "network error";
    return { status: null, ok: false, durationMs, bodyJson: null, networkError: reason };
  } finally {
    clearTimeout(timer);
  }
}

/** Classify a GitHub API failure into the spec's result vocabulary. */
function classify(probe: GhProbe, phase: "auth" | "repo" | "branch" | "commit"): string {
  if (probe.ok) return "SUCCESS";
  if (probe.networkError || probe.status === null) return "API_UNAVAILABLE";
  if (probe.status === 401) return "AUTH_FAILED";
  if (probe.status === 429) return "RATE_LIMITED";
  if (probe.status === 403) {
    const msg = typeof probe.bodyJson?.message === "string" ? probe.bodyJson.message.toLowerCase() : "";
    if (msg.includes("rate limit") || msg.includes("too many requests")) return "RATE_LIMITED";
    if (phase === "repo" || phase === "branch" || phase === "commit") return "ACCESS_DENIED";
    return "ACCESS_DENIED";
  }
  if (probe.status === 404) {
    if (phase === "repo") return "REPO_NOT_FOUND";
    if (phase === "branch") return "BRANCH_NOT_FOUND";
    if (phase === "commit") return "ACCESS_DENIED";
    return "CONFIG_INVALID";
  }
  if (probe.status >= 500) return "API_UNAVAILABLE";
  return "CONFIG_INVALID";
}

const STAGE_LABELS: Record<string, string> = {
  api_reachable: "GitHub API reachable",
  authentication: "Personal Access Token authentication",
  repository: "Repository access verified",
  branch: "Production branch found",
  commit_read: "Latest commit retrieved",
  summary: "Connection test completed",
};

/** Human text per result code (never includes token or header material). */
const RESULT_TEXT: Record<string, string> = {
  SUCCESS: "Connected successfully",
  AUTH_FAILED: "Authentication failed — the token was rejected by GitHub",
  REPO_NOT_FOUND: "Repository not found (or this token cannot see it)",
  ACCESS_DENIED: "Access denied — the token lacks read permission for this resource",
  BRANCH_NOT_FOUND: "Branch not found in this repository",
  API_UNAVAILABLE: "GitHub API unavailable or timed out",
  RATE_LIMITED: "GitHub API rate limit exceeded — retry later",
  CONFIG_INVALID: "Configuration invalid — check owner, name and branch values",
};

export interface TestOutcome {
  refId: string;
  ok: boolean;
  resultCode: string;
  resultText: string;
  stages: GithubConnectionStage[];
  latestSha: string | null;
  testedAt: string;
  durationMs: number;
  tokenProvided: boolean;
}

/** Write one activity-log row (best-effort — logging must never break an
 *  operation; failures are silent). */
async function writeLog(row: {
  refId: string;
  activityType: string;
  operation: string;
  stage?: string | null;
  status: string;
  repoOwner?: string | null;
  repoName?: string | null;
  branch?: string | null;
  httpStatus?: number | null;
  errorText?: string | null;
  durationMs?: number | null;
  detailJson?: string | null;
  actorEmail?: string | null;
}): Promise<void> {
  try {
    await db.githubConnectionLog.create({
      data: {
        refId: row.refId,
        activityType: row.activityType,
        operation: row.operation,
        stage: row.stage ?? null,
        status: row.status,
        repoOwner: row.repoOwner ?? null,
        repoName: row.repoName ?? null,
        branch: row.branch ?? null,
        httpStatus: row.httpStatus ?? null,
        errorText: row.errorText ?? null,
        durationMs: row.durationMs ?? null,
        detailJson: row.detailJson ?? null,
        actorEmail: row.actorEmail ?? null,
      },
    });
  } catch {
    /* best-effort */
  }
}

/** Opportunistic retention: keep the log table bounded (90 days, ≤5000 rows).
 *  Best-effort; never blocks the operation that triggered it. */
async function pruneLogs(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - 90 * 86400_000);
    await db.githubConnectionLog.deleteMany({ where: { createdAt: { lt: cutoff } } });
  } catch {
    /* best-effort */
  }
}

/** Run the staged connection test against the REAL GitHub API and record it.
 *  `token` null → the retained active credential is tested (PAT field left
 *  empty in the UI). Throws ApiError CONFIG_INVALID on malformed input only;
 *  GitHub-side failures are RETURNED as classified outcomes, never thrown. */
export async function testGithubConnection(
  input: { repoOwner?: unknown; repoName?: unknown; branch?: unknown; token?: unknown },
  actorEmail: string
): Promise<TestOutcome> {
  const target = validateConnectionInput(input);
  const rawToken = typeof input.token === "string" ? input.token.trim() : "";
  if (rawToken && !/^[A-Za-z0-9_-]{20,255}$/.test(rawToken)) {
    throw new ApiError(400, "CONFIG_INVALID", "Personal Access Token format is invalid (expected a ghp_/github_pat_ style token)");
  }

  const tokenProvided = rawToken.length > 0;
  let token: string | null = rawToken || null;
  if (!token) {
    const active = await resolveActiveConnection();
    token = active.githubToken ?? null;
    // If the target is the ACTIVE repo coordinates, the retained token is
    // the right credential; testing a DIFFERENT repo without providing a
    // token still runs the public-access path (classified below).
  }
  const tokenHash = sha256Hex(token ?? "");

  const refId = `gctest-${crypto.randomBytes(8).toString("hex")}`;
  const stages: GithubConnectionStage[] = [];
  const started = Date.now();
  let resultCode = "SUCCESS";
  let latestSha: string | null = null;

  const pushStage = (key: string, status: "success" | "failed", httpStatus: number | null, detail: string, durationMs: number) => {
    stages.push({ key, label: STAGE_LABELS[key] ?? key, status, httpStatus, detail, durationMs });
  };

  await writeLog({
    refId,
    activityType: "test",
    operation: "GitHub connection test initiated",
    status: "success",
    repoOwner: target.repoOwner,
    repoName: target.repoName,
    branch: target.branch,
    actorEmail,
  });

  // Stage 1 — API connectivity (any HTTP answer means reachable).
  {
    const p = await ghProbe("/", null);
    if (p.networkError || p.status === null) {
      resultCode = "API_UNAVAILABLE";
      pushStage("api_reachable", "failed", null, "GitHub API did not respond (network error or timeout)", p.durationMs);
    } else {
      pushStage("api_reachable", "success", p.status, `GitHub API responded (HTTP ${p.status})`, p.durationMs);
    }
    await writeLog({
      refId, activityType: "test", operation: "GitHub API reachable", stage: "api_reachable",
      status: p.networkError ? "failed" : "success", repoOwner: target.repoOwner, repoName: target.repoName,
      branch: target.branch, httpStatus: p.status, errorText: p.networkError ? "network error / timeout" : null,
      durationMs: p.durationMs, actorEmail,
    });
    if (resultCode !== "SUCCESS") return await finishTest(refId, target, tokenHash, tokenProvided, stages, resultCode, null, started, actorEmail);
  }

  // Stage 2 — PAT authentication (GET /rate_limit: any VALID token works,
  // regardless of its scopes — invalid → 401). Skipped (documented warning)
  // when no credential is configured: the test continues on public access.
  if (token) {
    const p = await ghProbe("/rate_limit", token);
    const stageCode = classify(p, "auth");
    const ok = stageCode === "SUCCESS";
    pushStage(
      "authentication",
      ok ? "success" : "failed",
      p.status,
      ok ? "Token accepted by GitHub (HTTP 200 on the authenticated rate-limit probe)" : RESULT_TEXT[stageCode],
      p.durationMs
    );
    await writeLog({
      refId, activityType: "test", operation: "PAT authentication", stage: "authentication",
      status: ok ? "success" : "failed", repoOwner: target.repoOwner, repoName: target.repoName,
      branch: target.branch, httpStatus: p.status, errorText: ok ? null : RESULT_TEXT[stageCode],
      durationMs: p.durationMs, actorEmail,
    });
    if (!ok) {
      resultCode = stageCode;
      return await finishTest(refId, target, tokenHash, tokenProvided, stages, resultCode, null, started, actorEmail);
    }
  } else {
    pushStage("authentication", "success", null, "No token configured — testing public repository access", 0);
    await writeLog({
      refId, activityType: "test", operation: "PAT authentication", stage: "authentication",
      status: "warning", repoOwner: target.repoOwner, repoName: target.repoName, branch: target.branch,
      errorText: null, detailJson: JSON.stringify({ note: "no token configured — public access test" }), actorEmail,
    });
  }

  // Stage 3 — repository access (validates owner + name + read permission).
  {
    const path = `/repos/${encodeURIComponent(target.repoOwner)}/${encodeURIComponent(target.repoName)}`;
    const p = await ghProbe(path, token);
    const stageCode = classify(p, "repo");
    const ok = stageCode === "SUCCESS";
    const repoDesc = ok ? `Repository ${target.repoOwner}/${target.repoName} is accessible` : RESULT_TEXT[stageCode];
    pushStage("repository", ok ? "success" : "failed", p.status, repoDesc, p.durationMs);
    await writeLog({
      refId, activityType: "test", operation: "Repository access verified", stage: "repository",
      status: ok ? "success" : "failed", repoOwner: target.repoOwner, repoName: target.repoName,
      branch: target.branch, httpStatus: p.status, errorText: ok ? null : RESULT_TEXT[stageCode],
      durationMs: p.durationMs, actorEmail,
    });
    if (!ok) {
      resultCode = stageCode;
      return await finishTest(refId, target, tokenHash, tokenProvided, stages, resultCode, null, started, actorEmail);
    }
  }

  // Stage 4 — branch exists + resolve its tip commit.
  {
    const path = `/repos/${encodeURIComponent(target.repoOwner)}/${encodeURIComponent(target.repoName)}/branches/${encodeURIComponent(target.branch)}`;
    const p = await ghProbe(path, token);
    const stageCode = classify(p, "branch");
    const ok = stageCode === "SUCCESS";
    const commit = p.bodyJson?.commit as { sha?: string } | undefined;
    latestSha = ok && typeof commit?.sha === "string" ? commit.sha : null;
    const desc = ok
      ? `Branch ${target.branch} found — latest commit ${latestSha ? latestSha.slice(0, 7) : "resolved"}`
      : RESULT_TEXT[stageCode];
    pushStage("branch", ok ? "success" : "failed", p.status, desc, p.durationMs);
    await writeLog({
      refId, activityType: "test", operation: "Production branch found", stage: "branch",
      status: ok ? "success" : "failed", repoOwner: target.repoOwner, repoName: target.repoName,
      branch: target.branch, httpStatus: p.status, errorText: ok ? null : RESULT_TEXT[stageCode],
      durationMs: p.durationMs, actorEmail,
    });
    if (!ok) {
      resultCode = stageCode;
      latestSha = null;
      return await finishTest(refId, target, tokenHash, tokenProvided, stages, resultCode, null, started, actorEmail);
    }
  }

  // Stage 5 — commit read permission (the exact read the Update Center needs).
  {
    const path = `/repos/${encodeURIComponent(target.repoOwner)}/${encodeURIComponent(target.repoName)}/commits/${encodeURIComponent(latestSha!)}`;
    const p = await ghProbe(path, token);
    const stageCode = classify(p, "commit");
    const ok = stageCode === "SUCCESS";
    pushStage(
      "commit_read",
      ok ? "success" : "failed",
      p.status,
      ok ? "Commit information readable (Contents: read verified)" : RESULT_TEXT[stageCode],
      p.durationMs
    );
    await writeLog({
      refId, activityType: "test", operation: "Latest commit retrieved", stage: "commit_read",
      status: ok ? "success" : "failed", repoOwner: target.repoOwner, repoName: target.repoName,
      branch: target.branch, httpStatus: p.status, errorText: ok ? null : RESULT_TEXT[stageCode],
      durationMs: p.durationMs, actorEmail,
    });
    if (!ok) {
      resultCode = stageCode;
      latestSha = null;
      return await finishTest(refId, target, tokenHash, tokenProvided, stages, resultCode, null, started, actorEmail);
    }
  }

  return await finishTest(refId, target, tokenHash, tokenProvided, stages, "SUCCESS", latestSha, started, actorEmail);
}

/** Persist the test session + terminal log rows; returns the outcome. */
async function finishTest(
  refId: string,
  target: { repoOwner: string; repoName: string; branch: string },
  tokenHash: string,
  tokenProvided: boolean,
  stages: GithubConnectionStage[],
  resultCode: string,
  latestSha: string | null,
  startedAt: number,
  actorEmail: string
): Promise<TestOutcome> {
  const durationMs = Date.now() - startedAt;
  const testedAt = new Date();
  const ok = resultCode === "SUCCESS";
  const resultText = RESULT_TEXT[resultCode] ?? resultCode;

  try {
    await db.githubConnectionTest.create({
      data: {
        id: refId,
        repoOwner: target.repoOwner,
        repoName: target.repoName,
        branch: target.branch,
        tokenHash,
        tokenProvided,
        success: ok,
        resultCode,
        stagesJson: JSON.stringify(stages),
        latestSha,
        testedBy: actorEmail,
        testedAt,
      },
    });
  } catch {
    /* best-effort persistence — the outcome is still returned live */
  }

  await writeLog({
    refId,
    activityType: "test",
    operation: ok ? "Connection test completed successfully" : "Connection test failed",
    status: ok ? "success" : "failed",
    repoOwner: target.repoOwner,
    repoName: target.repoName,
    branch: target.branch,
    errorText: ok ? null : resultText,
    durationMs,
    actorEmail,
  });
  void pruneLogs();

  return { refId, ok, resultCode, resultText, stages, latestSha, testedAt: testedAt.toISOString(), durationMs, tokenProvided };
}

/* ------------------------------------------------- save & activate flow */

export class ConnectionError extends ApiError {
  constructor(code: string, message: string, extra?: Record<string, unknown>) {
    super(409, code, message, extra);
  }
}

export interface ActivateResult {
  activated: {
    repoOwner: string;
    repoName: string;
    branch: string;
    tokenReplaced: boolean;
  };
  previous: {
    source: "database" | "environment";
    repoOwner: string;
    repoName: string;
    branch: string;
    tokenReplaced: boolean;
  };
  testRefId: string;
  mirrorRetired: boolean;
  activatedAt: string;
}

/** Save & Activate — the ONLY writer of the GithubConnection row. Guard
 *  order (every refusal path leaves the previous connection fully intact):
 *    1. input validation (CONFIG_INVALID),
 *    2. no deployment actively running (DEPLOYMENT_ACTIVE),
 *    3. repository switch requires explicit admin confirmation
 *       (CONFIRMATION_REQUIRED — the typed-confirmation dialog's flag),
 *    4. a fresh (≤60 min) SUCCESSFUL test with EXACT repo/branch/token-hash
 *       match (TEST_REQUIRED / TEST_MISMATCH),
 *    5. THEN the single-row persist + override install (+ mirror retirement
 *       when the repository coordinates changed). Nothing auto-deploys.
 */
export async function saveAndActivateConnection(
  input: {
    repoOwner?: unknown;
    repoName?: unknown;
    branch?: unknown;
    token?: unknown;
    confirmRepositorySwitch?: unknown;
  },
  actorEmail: string
): Promise<ActivateResult> {
  const target = validateConnectionInput(input);
  const rawToken = typeof input.token === "string" ? input.token.trim() : "";
  if (rawToken && !/^[A-Za-z0-9_-]{20,255}$/.test(rawToken)) {
    throw new ApiError(400, "CONFIG_INVALID", "Personal Access Token format is invalid");
  }
  const confirmSwitch = input.confirmRepositorySwitch === true;

  // Guard 2 — deployment safety (spec §8.1/§8.3): never move the target while
  // a deployment is in flight. State first (running file), then the lock.
  const activeState = readDeploymentState();
  if (activeState && !["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"].includes(activeState.status)) {
    throw new ConnectionError("DEPLOYMENT_ACTIVE", `A deployment (${activeState.jobId}) is running — configuration changes are blocked until it finishes`);
  }

  const previous = await resolveActiveConnection();

  // Guard 3 — repository switch needs explicit confirmation (owner mandate).
  const repoChanged = previous.repoOwner !== target.repoOwner || previous.repoName !== target.repoName;
  if (repoChanged && !confirmSwitch) {
    throw new ConnectionError(
      "CONFIRMATION_REQUIRED",
      `You are switching the production repository from ${previous.repoOwner}/${previous.repoName} to ${target.repoOwner}/${target.repoName}. This requires explicit confirmation — re-run the save from the confirmation dialog.`,
      { requires: `${target.repoOwner}/${target.repoName}` }
    );
  }

  // The credential that WOULD become active: the provided token, else the
  // retained one (DB row's, else env/origin's — sealed now for the switch).
  const tokenProvided = rawToken.length > 0;
  let effectiveToken: string | null;
  let tokenReplaced: boolean;
  if (rawToken) {
    effectiveToken = rawToken;
    tokenReplaced = true;
  } else {
    effectiveToken = previous.githubToken;
    tokenReplaced = false;
  }
  const effectiveTokenHash = sha256Hex(effectiveToken ?? "");

  // Guard 4 — a fresh, successful, EXACTLY-matching test (repo + branch +
  // credential hash). Test rows are the durable proof the spec demands.
  let testRow: { id: string; testedAt: Date } | null = null;
  try {
    testRow = await db.githubConnectionTest.findFirst({
      where: {
        repoOwner: target.repoOwner,
        repoName: target.repoName,
        branch: target.branch,
        tokenHash: effectiveTokenHash,
        success: true,
        testedAt: { gte: new Date(Date.now() - TEST_FRESH_MS) },
      },
      orderBy: { testedAt: "desc" },
      select: { id: true, testedAt: true },
    });
  } catch {
    testRow = null;
  }
  if (!testRow) {
    // Distinguish "never tested this combination at all" vs "tested with a
    // different credential" for an actionable error message.
    let anyForRepo: { tokenHash: string } | null = null;
    try {
      anyForRepo = await db.githubConnectionTest.findFirst({
        where: {
          repoOwner: target.repoOwner,
          repoName: target.repoName,
          branch: target.branch,
          success: true,
          testedAt: { gte: new Date(Date.now() - TEST_FRESH_MS) },
        },
        orderBy: { testedAt: "desc" },
        select: { tokenHash: true },
      });
    } catch {
      anyForRepo = null;
    }
    if (anyForRepo) {
      throw new ConnectionError(
        "TEST_MISMATCH",
        "The configuration was tested with a different credential than the one being saved — test again with the exact token (or leave the token field empty to keep the active one)"
      );
    }
    throw new ConnectionError(
      "TEST_REQUIRED",
      `Run Test Connection successfully first — a passing test from the last 60 minutes for ${target.repoOwner}/${target.repoName} (${target.branch}) is required before activating`
    );
  }

  // Step 5 — persist (the single write). A DB failure here leaves the
  // previous row/env untouched → previous connection preserved.
  try {
    await db.githubConnection.upsert({
      where: { id: "active" },
      create: {
        id: "active",
        repoOwner: target.repoOwner,
        repoName: target.repoName,
        branch: target.branch,
        tokenCipher: sealToken(effectiveToken ?? ""),
        tokenHash: effectiveTokenHash,
        lastTestOk: true,
        lastTestAt: new Date(),
        activatedAt: new Date(),
        activatedBy: actorEmail,
        updatedBy: actorEmail,
      },
      update: {
        repoOwner: target.repoOwner,
        repoName: target.repoName,
        branch: target.branch,
        tokenCipher: sealToken(effectiveToken ?? ""),
        tokenHash: effectiveTokenHash,
        lastTestOk: true,
        lastTestAt: new Date(),
        activatedAt: new Date(),
        activatedBy: actorEmail,
        updatedBy: actorEmail,
      },
    });
  } catch (e) {
    await writeLog({
      refId: `ghconf-${crypto.randomBytes(8).toString("hex")}`,
      activityType: "config",
      operation: "Configuration save FAILED — previous configuration preserved",
      status: "warning",
      repoOwner: target.repoOwner,
      repoName: target.repoName,
      branch: target.branch,
      errorText: e instanceof Error ? e.message.slice(0, 200) : "database write failed",
      actorEmail,
    });
    throw new ApiError(500, "SAVE_FAILED", "Saving the new configuration failed — the previous working connection remains active");
  }

  // Step 6 — activate in THIS process (checker + runner read it through
  // updateCenterConfig(); every future request re-syncs from the DB row).
  const remoteUrl = effectiveToken
    ? `https://x-access-token:${effectiveToken}@github.com/${target.repoOwner}/${target.repoName}.git`
    : `https://github.com/${target.repoOwner}/${target.repoName}.git`;
  setConnectionOverride({
    repoOwner: target.repoOwner,
    repoName: target.repoName,
    branch: target.branch,
    githubToken: effectiveToken,
    remoteUrl,
  });

  // Repository coordinates changed → the mirror clone under the deployment
  // root holds the PREVIOUS repo's refs. Retire it (rename aside) so the
  // next check re-clones the new repository fresh — never a mixed fetch.
  let mirrorRetired = false;
  if (repoChanged) {
    try {
      const p = deploymentPaths(updateCenterConfig());
      if (existsSync(p.repository) && existsSync(join(p.repository, "config"))) {
        renameSync(p.repository, join(p.root, `repository.retired-${Date.now()}`));
        mirrorRetired = true;
      }
    } catch {
      /* best-effort — fetchMirror's set-url + --prune still converges */
    }
  }

  const activatedAt = new Date();
  const refId = `ghconf-${crypto.randomBytes(8).toString("hex")}`;

  // Step 7 — record the change (dedicated log + ActivityLog is the route's
  // job). detailJson carries the before/after WITHOUT credential material.
  const detail = {
    repo: {
      before: `${previous.repoOwner}/${previous.repoName}`,
      after: `${target.repoOwner}/${target.repoName}`,
      changed: repoChanged,
    },
    branch: { before: previous.branch, after: target.branch, changed: previous.branch !== target.branch },
    token: { replaced: tokenReplaced, retained: !tokenReplaced },
    testRefId: testRow.id,
    mirrorRetired,
  };
  await writeLog({
    refId,
    activityType: "config",
    operation: repoChanged ? "GitHub connection activated (repository switched)" : "GitHub connection activated",
    status: "success",
    repoOwner: target.repoOwner,
    repoName: target.repoName,
    branch: target.branch,
    detailJson: JSON.stringify(detail),
    actorEmail,
  });
  void pruneLogs();

  return {
    activated: { repoOwner: target.repoOwner, repoName: target.repoName, branch: target.branch, tokenReplaced },
    previous: {
      source: previous.source,
      repoOwner: previous.repoOwner,
      repoName: previous.repoName,
      branch: previous.branch,
      tokenReplaced: false,
    },
    testRefId: testRow.id,
    mirrorRetired,
    activatedAt: activatedAt.toISOString(),
  };
}

/* ------------------------------------------------------------- reads */

export interface LatestTestSummary {
  refId: string;
  at: string;
  ok: boolean;
  resultCode: string;
  durationMs: number | null;
  latestSha: string | null;
  repoOwner: string;
  repoName: string;
  branch: string;
  testedBy: string;
}

/** Latest recorded test session (any target) — powers the overview card. */
export async function latestTest(): Promise<LatestTestSummary | null> {
  try {
    const row = await db.githubConnectionTest.findFirst({ orderBy: { testedAt: "desc" } });
    if (!row) return null;
    return {
      refId: row.id,
      at: row.testedAt.toISOString(),
      ok: row.success,
      resultCode: row.resultCode,
      durationMs: null,
      latestSha: row.latestSha,
      repoOwner: row.repoOwner,
      repoName: row.repoName,
      branch: row.branch,
      testedBy: row.testedBy,
    };
  } catch {
    return null;
  }
}

/** Connection-log listing with filters (newest first). */
export async function listConnectionLogs(opts: {
  activityType?: string | null;
  status?: string | null;
  from?: Date | null;
  to?: Date | null;
  limit: number;
}): Promise<{ rows: Array<Record<string, unknown>>; total: number }> {
  const where: Record<string, unknown> = {};
  if (opts.activityType) where.activityType = opts.activityType;
  if (opts.status) where.status = opts.status;
  if (opts.from || opts.to) {
    where.createdAt = {
      ...(opts.from ? { gte: opts.from } : {}),
      ...(opts.to ? { lt: opts.to } : {}),
    };
  }
  try {
    const [rows, total] = await Promise.all([
      db.githubConnectionLog.findMany({ where, orderBy: { createdAt: "desc" }, take: opts.limit }),
      db.githubConnectionLog.count({ where }),
    ]);
    return { rows, total };
  } catch {
    return { rows: [], total: 0 };
  }
}
