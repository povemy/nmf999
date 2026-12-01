module.exports = [
"[externals]/node:fs [external] (node:fs, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:fs", () => require("node:fs"));

module.exports = mod;
}),
"[externals]/node:path [external] (node:path, cjs)", ((__turbopack_context__, module, exports) => {

var mod = __turbopack_context__.x("node:path", () => require("node:path"));

module.exports = mod;
}),
"[project]/src/instrumentation-node.ts [instrumentation] (ecmascript)", ((__turbopack_context__) => {
"use strict";

__turbopack_context__.s([
    "enforceProductionSecrets",
    ()=>enforceProductionSecrets,
    "registerNodeEnvGuard",
    ()=>registerNodeEnvGuard,
    "warnProductionSecrets",
    ()=>warnProductionSecrets
]);
/**
 * instrumentation-node.ts — Node-runtime vault loader for NOMOFEE.
 *
 * ONLY imported dynamically from src/instrumentation.ts when
 * NEXT_RUNTIME === "nodejs" — never bundled for the Edge Runtime.
 *
 * Why this exists: this sandbox's harness resets `.env` to a stale
 * 50-byte SQLite-only file on session restarts, which removes
 * SUPABASE_DATABASE_URL and crashes Prisma (P1012). If those variables
 * are missing at server boot, this guard reloads them from the durable
 * vault so the server always starts with credentials — even when Next.js
 * is started directly (bypassing scripts/ensure-env.ts) or when a
 * mid-session `.env` reset triggers a Turbopack reload.
 *
 * Vault priority:
 *   1. $NOMOFEE_ENV_VAULT       — optional explicit override
 *   2. upload/.env.vault        — ossfs mount, survives sandbox resets/rsync
 *   3. /tmp/nomofee-env/.env    — tmp snapshot
 *   4. /tmp/my-project/.env     — legacy tmp snapshot
 *
 * Rules:
 *  - NEVER overrides a variable already present in process.env
 *    (explicit environment always wins).
 *  - NEVER logs secret values — only key names and vault paths.
 */ var __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$fs__$5b$external$5d$__$28$node$3a$fs$2c$__cjs$29$__ = __turbopack_context__.i("[externals]/node:fs [external] (node:fs, cjs)");
var __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$path__$5b$external$5d$__$28$node$3a$path$2c$__cjs$29$__ = __turbopack_context__.i("[externals]/node:path [external] (node:path, cjs)");
;
;
const REQUIRED = [
    "SUPABASE_DATABASE_URL",
    "SUPABASE_URL",
    "SUPABASE_ANON_KEY",
    "SUPABASE_SERVICE_ROLE_KEY"
];
async function registerNodeEnvGuard() {
    const missing = REQUIRED.filter((k)=>!process.env[k]);
    if (missing.length === 0) return;
    console.warn(`[instrumentation] env guard: missing at boot: ${missing.join(", ")} — loading from vault`);
    const candidates = [
        process.env.NOMOFEE_ENV_VAULT,
        (0, __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$path__$5b$external$5d$__$28$node$3a$path$2c$__cjs$29$__["join"])(process.cwd(), "upload", ".env.vault"),
        "/tmp/nomofee-env/.env",
        "/tmp/my-project/.env"
    ].filter((p)=>typeof p === "string" && p.length > 0);
    for (const vault of candidates){
        if (!(0, __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$fs__$5b$external$5d$__$28$node$3a$fs$2c$__cjs$29$__["existsSync"])(vault)) continue;
        let loaded = 0;
        try {
            const text = (0, __TURBOPACK__imported__module__$5b$externals$5d2f$node$3a$fs__$5b$external$5d$__$28$node$3a$fs$2c$__cjs$29$__["readFileSync"])(vault, "utf8");
            for (const rawLine of text.split(/\r?\n/)){
                const line = rawLine.trim();
                if (!line || line.startsWith("#")) continue;
                const m = line.match(/^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/);
                if (!m) continue;
                const key = m[1];
                if (process.env[key] !== undefined) continue; // never override explicit env
                let value = m[2].trim();
                if (value.startsWith('"') && value.endsWith('"') || value.startsWith("'") && value.endsWith("'")) {
                    value = value.slice(1, -1);
                }
                process.env[key] = value;
                loaded++;
            }
        } catch  {
            continue; // unreadable vault — try next candidate
        }
        if (loaded > 0) {
            console.log(`[instrumentation] env guard: ${loaded} var(s) loaded from ${vault}`);
        }
        const stillMissing = REQUIRED.filter((k)=>!process.env[k]);
        if (stillMissing.length === 0) return;
        if (loaded > 0) {
            console.error(`[instrumentation] vault ${vault} lacked: ${stillMissing.join(", ")} — trying next`);
        }
    }
    console.error(`[instrumentation] env guard FATAL: SUPABASE_* credentials unavailable at boot ` + `(checked vaults: ${candidates.join(", ")}). Database-backed routes will fail.`);
}
/**
 * F-04/F-23 remediation → P2.3-7 (Phase 2.3 audit: "production boot should
 * FAIL CLEARLY when mandatory secrets are missing", not just warn):
 *
 *  MANDATORY (boot-fatal in production — these guard money/security surfaces
 *  and every one of them previously only WARNED while its endpoint failed
 *  closed per-request): PSP_WEBHOOK_SECRET, CRON_SECRET, MFA_ENCRYPTION_KEY,
 *  IMPORT_TOKEN_ENC_KEY, ORDER_ACCESS_SECRET, EMAIL_OTP_SECRET, plus the
 *  EMAIL_PROVIDER block (guest checkout + claiming REQUIRE transactional
 *  email — email is not a pre-launch optional). A missing entry THROWS from
 *  register() → the Next.js server boot aborts with a clear, actionable
 *  error listing every missing variable.
 *
 *  WARN-only (legitimately optional / degraded-mode surfaces): every one of
 *  these fails closed at its own endpoint when unset, but a deploy may
 *  deliberately run without them (read-only metrics disabled, chat relay
 *  down, shipping webhooks pending integration, import caps dev-only …).
 *
 *  Dev/sandbox: completely permissive (documented fallbacks keep the mock
 *  rails working — the running dev server never hits this branch).
 */ const PRODUCTION_MANDATORY_SECRETS = [
    {
        key: "PSP_WEBHOOK_SECRET",
        why: "HMAC signing for POST /api/webhooks/payments/[provider] — money events"
    },
    {
        key: "CRON_SECRET",
        why: "timing-safe auth for POST /api/cron/* (scheduler ticks) + GET /api/health/scheduler"
    },
    {
        key: "MFA_ENCRYPTION_KEY",
        why: "AES-GCM at-rest key for admin TOTP secrets (503 MFA_NOT_CONFIGURED without it)"
    },
    {
        key: "IMPORT_TOKEN_ENC_KEY",
        why: "AES-GCM key for marketplace OAuth token storage (503 SECRETBOX_NOT_CONFIGURED without it)"
    },
    {
        key: "ORDER_ACCESS_SECRET",
        why: "HMAC key for guest order-access grants on lookup/receipt"
    },
    {
        key: "EMAIL_OTP_SECRET",
        why: "HMAC key for email-OTP challenges (guest checkout + claiming)"
    }
];
/** Provider-block validation: transactional email is REQUIRED in production
 *  (guest-order OTP + shopper email verification + claiming depend on it).
 *  Returns the fatal problem description, or null when configured correctly. */ function emailProviderProblem(env) {
    const provider = (env.EMAIL_PROVIDER ?? "").trim().toLowerCase();
    if (!provider) {
        return "EMAIL_PROVIDER is not set — transactional email is REQUIRED in production (guest-order OTP, shopper email verification, order claiming). Configure a provider (see .env.example).";
    }
    if (provider === "resend") {
        if (!(env.RESEND_API_KEY ?? "").trim()) return "EMAIL_PROVIDER=resend requires RESEND_API_KEY (sending-access key from the Resend dashboard).";
        if (!(env.EMAIL_FROM ?? "").trim()) return "EMAIL_PROVIDER=resend requires EMAIL_FROM (verified sender identity).";
        return null;
    }
    if (provider === "mailpit") {
        return "EMAIL_PROVIDER=mailpit is a DEV-ONLY catcher (ignored in production). Select a production provider: EMAIL_PROVIDER=resend.";
    }
    return `EMAIL_PROVIDER="${provider}" has no adapter compiled in (implemented: resend, mailpit-dev-only). Email delivery would fail closed.`;
}
// NOT boot-fatal, but each one silently DOWNGRADES or disables a surface —
// surfaced loudly at boot so an operator cannot miss it.
const PRODUCTION_WARN_SECRETS = [
    {
        key: "SHIPPING_WEBHOOK_SECRET",
        note: "POST /api/shipping/webhook/[provider] (AWB state transitions) will FAIL CLOSED (503) until set"
    },
    {
        key: "CHAT_RELAY_SECRET",
        note: "chat relay :3103 /broadcast (room broadcasts) rejects every call (401) until set"
    },
    {
        key: "METRICS_TOKEN",
        note: "GET /api/metrics stays disabled (503) until set — monitoring honesty: no token, no metrics"
    },
    {
        key: "IMPORT_CAP_SECRET",
        note: "import job-creation caps fail closed (503 IMPORT_CAP_SECRET_UNSET) until set"
    },
    {
        key: "RESEND_WEBHOOK_SECRET",
        note: "POST /api/webhooks/email/resend (delivery events + suppression sync) fails closed (503) until set"
    }
];
function isSet(v) {
    return typeof v === "string" && v.trim() !== "";
}
function enforceProductionSecrets() {
    if ("TURBOPACK compile-time truthy", 1) return;
    //TURBOPACK unreachable
    ;
    const fatal = undefined;
    const s = undefined;
    const providerProblem = undefined;
    const s1 = undefined;
}
function warnProductionSecrets() {
    if ("TURBOPACK compile-time truthy", 1) return;
    //TURBOPACK unreachable
    ;
    const missing = undefined;
    const s = undefined;
    const providerProblem = undefined;
    const s1 = undefined;
}
}),
];

//# sourceMappingURL=%5Broot-of-the-server%5D__09p2d0blw84a0._.js.map