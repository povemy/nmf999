// ============================================================================
// env-schema (G0.6 — GROUNDWORK-ROADMAP.md "Origin & Endpoint Decoupling")
// ----------------------------------------------------------------------------
// Boot-time SHAPE validation for the G0 runtime-endpoint variables. Every one
// of them is optional-with-sane-default (the sandbox/dev surface never sets
// them), so an EMPTY/missing value is VALID — only malformed values fail.
// G2 adds the upload-storage variables (STORAGE_MODE / UPLOADS_DIR — same
// optional-with-default contract).
//
// Enforcement contract (wired in src/instrumentation.ts, nodejs branch):
//   • NODE_ENV != production → console.warn the problems (never fatal — the
//     running dev server must keep booting; runtime-config.ts also degrades
//     each bad value to its default client-side).
//   • NODE_ENV == production → THROW (fail fast): a split/native deployment
//     with a typo'd origin would serve a broken app that silently points
//     nowhere; loud boot failure is the cheaper failure (same philosophy as
//     enforceProductionSecrets in instrumentation-node.ts).
// ============================================================================

import path from "node:path";

/** Acceptable origin schemes for CORS/CSP lists. http(s) covers web tiers;
 *  capacitor:// + ionic:// are the WKWebView origins of a Capacitor shell;
 *  file:// covers local static-export debugging. */
const ORIGIN_SCHEME = /^(https?|capacitor|ionic|file):\/\//i;

/** A CORS allowlist entry: origin-shaped, no path/query tolerated (an origin
 *  is scheme://host[:port] — anything else can never match an Origin header). */
function isOriginLike(value: string): boolean {
  if (!ORIGIN_SCHEME.test(value)) return false;
  try {
    const u = new URL(value);
    // URL() normalizes; a value like "https://x.example.com/junk" carries a
    // path and must be rejected — it would never equal a browser Origin.
    return u.pathname === "/" || u.pathname === "";
  } catch {
    return false;
  }
}

/** Split a comma-separated env list into trimmed non-empty entries. */
function list(env: Record<string, string | undefined>, key: string): string[] {
  return (env[key] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Validate the G0 variable SHAPE against `env` (usually process.env).
 * Returns a list of human-readable problems — EMPTY means fully valid
 * (including "everything unset", the sandbox default posture).
 */
export function runtimeEnvProblems(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];

  // --- client-visible endpoint config -------------------------------------
  const apiBase = (env.NEXT_PUBLIC_API_BASE_URL ?? "").trim();
  if (apiBase) {
    if (!/^https?:\/\//i.test(apiBase)) {
      problems.push(`NEXT_PUBLIC_API_BASE_URL must be an absolute http(s) origin (got "${apiBase}")`);
    } else {
      try {
        const u = new URL(apiBase);
        if (u.pathname && u.pathname !== "/") {
          problems.push(`NEXT_PUBLIC_API_BASE_URL should be a bare origin (got path "${u.pathname}")`);
        }
      } catch {
        problems.push(`NEXT_PUBLIC_API_BASE_URL is not a parseable URL (got "${apiBase}")`);
      }
    }
  }

  const wsUrl = (env.NEXT_PUBLIC_WS_URL ?? "").trim();
  if (wsUrl && !/^(https?|wss?):\/\//i.test(wsUrl) && !wsUrl.startsWith("/")) {
    problems.push(
      `NEXT_PUBLIC_WS_URL must be an absolute http(s)/ws(s) URL or a "/…"-relative gateway path (got "${wsUrl}")`
    );
  }

  const variant = (env.NEXT_PUBLIC_APP_VARIANT ?? "").trim().toLowerCase();
  if (variant && variant !== "web" && variant !== "native") {
    problems.push(`NEXT_PUBLIC_APP_VARIANT must be "web" or "native" (got "${variant}")`);
  }

  // --- server CORS allowlist (proxy.ts + chat hub read this) ---------------
  for (const entry of list(env, "CORS_ALLOWED_ORIGINS")) {
    if (!isOriginLike(entry)) {
      problems.push(`CORS_ALLOWED_ORIGINS entry "${entry}" is not a bare origin (scheme://host[:port])`);
    }
  }

  // --- CSP additions (next.config.ts reads these at build time) -----------
  for (const entry of list(env, "CSP_CONNECT_EXTRA")) {
    if (!isOriginLike(entry)) {
      problems.push(`CSP_CONNECT_EXTRA entry "${entry}" is not a bare origin`);
    }
  }
  for (const token of list(env, "CSP_FRAME_ANCESTORS")) {
    // The ONE directive token allowed here is 'self'; everything else must be
    // a bare origin — wildcards/sources like 'none' would be meaningless.
    if (token !== "'self'" && !isOriginLike(token)) {
      problems.push(`CSP_FRAME_ANCESTORS entry "${token}" must be 'self' or a bare origin`);
    }
  }

  // --- upload storage (G2.1 — src/lib/storage) -----------------------------
  const storageMode = (env.STORAGE_MODE ?? "").trim().toLowerCase();
  if (storageMode && storageMode !== "local" && storageMode !== "r2" && storageMode !== "bunny" && storageMode !== "supabase") {
    problems.push(`STORAGE_MODE must be "local", "r2", "bunny" or "supabase" (got "${storageMode}")`);
  }
  if (storageMode === "supabase") {
    // Reserved mode name with NO driver (parked, roadmap §8) — this value
    // would make every upload fail loudly at runtime; catch it at boot.
    problems.push('STORAGE_MODE=supabase has no driver implementation (parked) — use "local", "r2" or "bunny"');
  }
  if (storageMode === "r2") {
    // The R2 driver (src/lib/storage/r2.ts) is implemented but DORMANT until
    // every credential is present — check shape AND presence at boot.
    for (const k of ["R2_ACCOUNT_ID", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "R2_BUCKET", "R2_PUBLIC_BASE_URL"]) {
      if (!(env[k] ?? "").trim()) {
        problems.push(`STORAGE_MODE=r2 requires ${k} to be set (server env — never NEXT_PUBLIC)`);
      }
    }
    const accountId = (env.R2_ACCOUNT_ID ?? "").trim();
    if (accountId && !/^[A-Za-z0-9-]{8,64}$/.test(accountId)) {
      problems.push(`R2_ACCOUNT_ID must be the Cloudflare account id (alphanumeric, got "${accountId}")`);
    }
    const bucket = (env.R2_BUCKET ?? "").trim();
    if (bucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) {
      problems.push(`R2_BUCKET must be a valid bucket name (3-63 chars, lowercase alnum/hyphen/dot, got "${bucket}")`);
    }
    const publicBase = (env.R2_PUBLIC_BASE_URL ?? "").trim();
    if (publicBase && !/^https:\/\//i.test(publicBase)) {
      problems.push(`R2_PUBLIC_BASE_URL must be an absolute https origin — the bucket's custom domain (got "${publicBase}")`);
    } else if (publicBase) {
      try {
        const u = new URL(publicBase);
        if (u.pathname && u.pathname !== "/") {
          problems.push(`R2_PUBLIC_BASE_URL must be a bare origin (got path "${u.pathname}")`);
        }
      } catch {
        problems.push(`R2_PUBLIC_BASE_URL is not a parseable URL (got "${publicBase}")`);
      }
    }
  }
  // --- Bunny.net storage + CDN (PHASE 2A — src/lib/storage/bunny.ts) ------
  // Mandatory ONLY when STORAGE_MODE=bunny (never demanded while another
  // provider is active). The zone PASSWORD is validated for PRESENCE ONLY
  // — shape-checking a secret would leak its value into boot output.
  if (storageMode === "bunny") {
    for (const k of ["BUNNY_STORAGE_ZONE", "BUNNY_STORAGE_PASSWORD", "BUNNY_STORAGE_REGION", "BUNNY_CDN_BASE_URL"]) {
      if (!(env[k] ?? "").trim()) {
        problems.push(`STORAGE_MODE=bunny requires ${k} to be set (server env — never NEXT_PUBLIC)`);
      }
    }
    const zone = (env.BUNNY_STORAGE_ZONE ?? "").trim();
    if (zone && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(zone)) {
      problems.push(`BUNNY_STORAGE_ZONE must be the exact Storage Zone name (alphanumeric/hyphen/underscore, got "${zone}")`);
    }
    const region = (env.BUNNY_STORAGE_REGION ?? "").trim().toLowerCase();
    // Fixed region table (src/lib/storage/bunny.ts BUNNY_REGION_HOSTS) —
    // arbitrary endpoint URLs are structurally impossible: the host is
    // derived from this code, never configured.
    const bunnyRegions = ["de", "uk", "ny", "la", "sg", "se", "br", "jh", "syd"];
    if (region && !bunnyRegions.includes(region)) {
      problems.push(`BUNNY_STORAGE_REGION must be one of ${bunnyRegions.join(", ")} (got "${region}")`);
    }
    const cdnBase = (env.BUNNY_CDN_BASE_URL ?? "").trim();
    if (cdnBase && !/^https:\/\//i.test(cdnBase)) {
      problems.push(`BUNNY_CDN_BASE_URL must be an absolute https origin — the Pull Zone hostname (got "${cdnBase}")`);
    } else if (cdnBase) {
      try {
        const u = new URL(cdnBase);
        if (u.pathname && u.pathname !== "/") {
          problems.push(`BUNNY_CDN_BASE_URL must be a bare origin (got path "${u.pathname}")`);
        }
      } catch {
        problems.push(`BUNNY_CDN_BASE_URL is not a parseable URL (got "${cdnBase}")`);
      }
    }
  }
  const uploadsDir = (env.UPLOADS_DIR ?? "").trim();
  if (uploadsDir && !path.isAbsolute(uploadsDir)) {
    problems.push(`UPLOADS_DIR must be an ABSOLUTE directory path (got "${uploadsDir}") — relative roots resolve against process.cwd()`);
  }

  // --- PHASE 2B — CDN management secrets (src/lib/media/cdn.ts) -------------
  // ALL OPTIONAL: cache purge for Bunny needs the ACCOUNT-level API key
  // (deliberately SEPARATE from the Storage Zone password — never the same
  // credential), Cloudflare cache purge needs an API token + zone id. When
  // unset the CDN tab reports purge "not configured" honestly — it never
  // pretends the capability exists. Presence-only checks (secrets are never
  // shape-validated with their value echoed).
  const bunnyAccountKey = (env.BUNNY_ACCOUNT_API_KEY ?? "").trim();
  if (bunnyAccountKey && /\s/.test(bunnyAccountKey)) {
    problems.push("BUNNY_ACCOUNT_API_KEY must not contain whitespace (a single API key value)");
  }
  if (bunnyAccountKey && bunnyAccountKey === (env.BUNNY_STORAGE_PASSWORD ?? "").trim()) {
    problems.push("BUNNY_ACCOUNT_API_KEY must NOT equal BUNNY_STORAGE_PASSWORD — the account API key is a separate credential from the Storage Zone password");
  }
  const cfToken = (env.CLOUDFLARE_API_TOKEN ?? "").trim();
  const cfZone = (env.CLOUDFLARE_ZONE_ID ?? "").trim();
  if ((cfToken && !cfZone) || (!cfToken && cfZone)) {
    problems.push("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ZONE_ID must be set together (Cloudflare cache purge needs both)");
  }
  if (cfZone && !/^[a-z0-9]{20,64}$/i.test(cfZone)) {
    // Zone ids are 32-char hex; allow a little slack, flag obvious garbage.
    problems.push(`CLOUDFLARE_ZONE_ID must be the zone's hexadecimal id (got "${cfZone}")`);
  }

  // --- PHASE 2C — Bunny Stream video credentials (src/lib/media/video/*) ---
  // ALL OPTIONAL by design (spec §9): Bunny Stream is a SEPARATE product from
  // Bunny Storage with SEPARATE credentials. Unset = the Video & Streaming tab
  // reports the provider honestly as "implemented, unconfigured". When set,
  // shape-validate and enforce the separation rules:
  //   • the Stream API key must NEVER equal the Storage Zone password or the
  //     account API key (three distinct credentials, three distinct roles);
  //   • the library id is numeric (Bunny Stream library ids are integers);
  //   • the webhook secret is an opaque shared secret, never echoed.
  const streamLibraryId = (env.BUNNY_STREAM_LIBRARY_ID ?? "").trim();
  if (streamLibraryId && !/^\d{1,10}$/.test(streamLibraryId)) {
    problems.push(`BUNNY_STREAM_LIBRARY_ID must be the numeric Stream library id (got "${streamLibraryId}")`);
  }
  const streamApiKey = (env.BUNNY_STREAM_API_KEY ?? "").trim();
  if (streamApiKey && /\s/.test(streamApiKey)) {
    problems.push("BUNNY_STREAM_API_KEY must not contain whitespace (a single API key value)");
  }
  if (streamApiKey && streamApiKey === (env.BUNNY_STORAGE_PASSWORD ?? "").trim()) {
    problems.push("BUNNY_STREAM_API_KEY must NOT equal BUNNY_STORAGE_PASSWORD — Bunny Stream and Bunny Storage are separate services with separate credentials (spec §9)");
  }
  if (streamApiKey && streamApiKey === bunnyAccountKey) {
    problems.push("BUNNY_STREAM_API_KEY must NOT equal BUNNY_ACCOUNT_API_KEY — use a dedicated, scoped Stream library API key, never the global account key");
  }
  if (streamLibraryId && !streamApiKey) {
    problems.push("BUNNY_STREAM_LIBRARY_ID is set but BUNNY_STREAM_API_KEY is missing — configure both or neither");
  }
  if (!streamLibraryId && streamApiKey) {
    problems.push("BUNNY_STREAM_API_KEY is set but BUNNY_STREAM_LIBRARY_ID is missing — configure both or neither");
  }
  const streamWebhookSecret = (env.BUNNY_STREAM_WEBHOOK_SECRET ?? "").trim();
  if (streamWebhookSecret && streamWebhookSecret.length < 16) {
    problems.push("BUNNY_STREAM_WEBHOOK_SECRET should be at least 16 characters (an opaque shared secret, e.g. 32+ random hex)");
  }

  return problems;
}

/**
 * Boot gate. Called from instrumentation.ts (nodejs runtime, after the env
 * vault load so explicit env wins). Dev/sandbox: warn-only. Production:
 * throw with the full problem list — fail fast on a broken deployment
 * config rather than serving an app pointed at nothing.
 */
export function enforceRuntimeEnvShape(): void {
  const problems = runtimeEnvProblems(process.env as unknown as Record<string, string | undefined>);
  if (problems.length === 0) return;
  const banner =
    `[instrumentation] G0 runtime-env validation failed — ${problems.length} problem(s):\n` +
    problems.map((p) => `  - ${p}`).join("\n");
  if (process.env.NODE_ENV === "production") {
    throw new Error(banner);
  }
  console.warn(banner);
}
