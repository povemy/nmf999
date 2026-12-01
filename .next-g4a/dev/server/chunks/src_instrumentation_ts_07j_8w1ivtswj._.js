module.exports = [
"[project]/src/instrumentation.ts [instrumentation] (ecmascript)", ((__turbopack_context__) => {
"use strict";

/**
 * instrumentation.ts — server-boot environment guard for NOMOFEE (entry).
 *
 * Next.js calls `register()` once at server boot (dev AND production),
 * BEFORE any route handler or lib module (including src/lib/db.ts, which
 * instantiates PrismaClient) is imported.
 *
 * IMPORTANT: this file is ALSO compiled for the Edge Runtime, where
 * node:fs / process.cwd() are unavailable. Therefore all Node-only vault
 * loading lives in ./instrumentation-node and is imported ONLY inside the
 * nodejs runtime branch (the pattern recommended by Next.js docs).
 */ __turbopack_context__.s([
    "register",
    ()=>register
]);
async function register() {
    if ("TURBOPACK compile-time falsy", 0) //TURBOPACK unreachable
    ;
    const { registerNodeEnvGuard, enforceProductionSecrets } = await __turbopack_context__.A("[project]/src/instrumentation-node.ts [instrumentation] (ecmascript, async loader)");
    await registerNodeEnvGuard();
    // G0.6 (GROUNDWORK-ROADMAP.md): validate the runtime-endpoint env SHAPE
    // (NEXT_PUBLIC_API_BASE_URL / _WS_URL / _APP_VARIANT, CORS_ALLOWED_ORIGINS,
    // CSP_* lists). Runs AFTER the vault load so explicit env wins. Warn-only
    // in dev/sandbox; throws in production (fail-fast on a broken split/native
    // deployment config) — see src/lib/config/env-schema.ts.
    const { enforceRuntimeEnvShape } = await __turbopack_context__.A("[project]/src/lib/config/env-schema.ts [instrumentation] (ecmascript, async loader)");
    enforceRuntimeEnvShape();
    // P2.3-7 (Phase 2.3 audit): production boot now FAILS CLOSED when mandatory
    // secrets are missing (money/security surfaces: PSP webhook signing, cron
    // auth, MFA + token encryption keys, OTP/order-access HMAC keys, email
    // provider). Dev/sandbox stays fully permissive — this call is a no-op
    // outside NODE_ENV=production, so the running dev server is unaffected.
    enforceProductionSecrets();
}
}),
];

//# sourceMappingURL=src_instrumentation_ts_07j_8w1ivtswj._.js.map