module.exports = [
"[externals]/node:path [external] (node:path, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:path", () => require("node:path"));

module.exports = mod;
}),
"[project]/src/lib/config/env-schema.ts [instrumentation] (ecmascript)", ((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "enforceRuntimeEnvShape",
    ()=>enforceRuntimeEnvShape,
    "runtimeEnvProblems",
    ()=>runtimeEnvProblems
]);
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
var __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$path__$5b$external$5d$__$28$node$3a$path$2c$__cjs$29$__ = __turbopack_context__.i("[externals]/node:path [external] (node:path, cjs)");
;
/** Acceptable origin schemes for CORS/CSP lists. http(s) covers web tiers;
 *  capacitor:// + ionic:// are the WKWebView origins of a Capacitor shell;
 *  file:// covers local static-export debugging. */ const ORIGIN_SCHEME = /^(https?|capacitor|ionic|file):\/\//i;
/** A CORS allowlist entry: origin-shaped, no path/query tolerated (an origin
 *  is scheme://host[:port] — anything else can never match an Origin header). */ function isOriginLike(value) {
    if (!ORIGIN_SCHEME.test(value)) return false;
    try {
        const u = new URL(value);
        // URL() normalizes; a value like "https://x.example.com/junk" carries a
        // path and must be rejected — it would never equal a browser Origin.
        return u.pathname === "/" || u.pathname === "";
    } catch  {
        return false;
    }
}
/** Split a comma-separated env list into trimmed non-empty entries. */ function list(env, key) {
    return (env[key] ?? "").split(",").map((s)=>s.trim()).filter((s)=>s.length > 0);
}
function runtimeEnvProblems(env) {
    const problems = [];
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
            } catch  {
                problems.push(`NEXT_PUBLIC_API_BASE_URL is not a parseable URL (got "${apiBase}")`);
            }
        }
    }
    const wsUrl = (env.NEXT_PUBLIC_WS_URL ?? "").trim();
    if (wsUrl && !/^(https?|wss?):\/\//i.test(wsUrl) && !wsUrl.startsWith("/")) {
        problems.push(`NEXT_PUBLIC_WS_URL must be an absolute http(s)/ws(s) URL or a "/…"-relative gateway path (got "${wsUrl}")`);
    }
    const variant = (env.NEXT_PUBLIC_APP_VARIANT ?? "").trim().toLowerCase();
    if (variant && variant !== "web" && variant !== "native") {
        problems.push(`NEXT_PUBLIC_APP_VARIANT must be "web" or "native" (got "${variant}")`);
    }
    // --- server CORS allowlist (proxy.ts + chat hub read this) ---------------
    for (const entry of list(env, "CORS_ALLOWED_ORIGINS")){
        if (!isOriginLike(entry)) {
            problems.push(`CORS_ALLOWED_ORIGINS entry "${entry}" is not a bare origin (scheme://host[:port])`);
        }
    }
    // --- CSP additions (next.config.ts reads these at build time) -----------
    for (const entry of list(env, "CSP_CONNECT_EXTRA")){
        if (!isOriginLike(entry)) {
            problems.push(`CSP_CONNECT_EXTRA entry "${entry}" is not a bare origin`);
        }
    }
    for (const token of list(env, "CSP_FRAME_ANCESTORS")){
        // The ONE directive token allowed here is 'self'; everything else must be
        // a bare origin — wildcards/sources like 'none' would be meaningless.
        if (token !== "'self'" && !isOriginLike(token)) {
            problems.push(`CSP_FRAME_ANCESTORS entry "${token}" must be 'self' or a bare origin`);
        }
    }
    // --- upload storage (G2.1 — src/lib/storage) -----------------------------
    const storageMode = (env.STORAGE_MODE ?? "").trim().toLowerCase();
    if (storageMode && storageMode !== "local" && storageMode !== "r2" && storageMode !== "supabase") {
        problems.push(`STORAGE_MODE must be "local", "r2" or "supabase" (got "${storageMode}")`);
    }
    if (storageMode === "supabase") {
        // Reserved mode name with NO driver (parked, roadmap §8) — this value
        // would make every upload fail loudly at runtime; catch it at boot.
        problems.push('STORAGE_MODE=supabase has no driver implementation (parked) — use "local" or "r2"');
    }
    if (storageMode === "r2") {
        // The R2 driver (src/lib/storage/r2.ts) is implemented but DORMANT until
        // every credential is present — check shape AND presence at boot.
        for (const k of [
            "R2_ACCOUNT_ID",
            "R2_ACCESS_KEY_ID",
            "R2_SECRET_ACCESS_KEY",
            "R2_BUCKET",
            "R2_PUBLIC_BASE_URL"
        ]){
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
            } catch  {
                problems.push(`R2_PUBLIC_BASE_URL is not a parseable URL (got "${publicBase}")`);
            }
        }
    }
    const uploadsDir = (env.UPLOADS_DIR ?? "").trim();
    if (uploadsDir && !__TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$path__$5b$external$5d$__$28$node$3a$path$2c$__cjs$29$__["default"].isAbsolute(uploadsDir)) {
        problems.push(`UPLOADS_DIR must be an ABSOLUTE directory path (got "${uploadsDir}") — relative roots resolve against process.cwd()`);
    }
    return problems;
}
function enforceRuntimeEnvShape() {
    const problems = runtimeEnvProblems(process.env);
    if (problems.length === 0) return;
    const banner = `[instrumentation] G0 runtime-env validation failed — ${problems.length} problem(s):\n` + problems.map((p)=>`  - ${p}`).join("\n");
    if ("TURBOPACK compile-time falsy", 0) //TURBOPACK unreachable
    ;
    console.warn(banner);
}
}),
];

//# sourceMappingURL=%5Broot-of-the-server%5D__02b6amm_os7u1._.js.map