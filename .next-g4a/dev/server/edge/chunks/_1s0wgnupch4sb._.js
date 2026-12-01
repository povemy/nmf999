(globalThis["TURBOPACK"] || (globalThis["TURBOPACK"] = [])).push(["chunks/_1s0wgnupch4sb._.js",
"[project]/node_modules/next/dist/esm/build/templates/edge-wrapper.js { MODULE => \"[project]/src/instrumentation.ts [instrumentation-edge] (ecmascript)\" } [instrumentation-edge] (ecmascript)", ((__turbopack_context__, module, exports) => {

// The wrapped module could be an async module, we handle that with the proxy
// here. The comma expression makes sure we don't call the function with the
// module as the "this" arg.
// Turn exports into functions that are also a thenable. This way you can await the whole object
// or  exports (e.g. for Components) or call them directly as though they are async functions
// (e.g. edge functions/middleware, this is what the Edge Runtime does).
// Catch promise to prevent UnhandledPromiseRejectionWarning, this will be propagated through
// the awaited export(s) anyway.
self._ENTRIES ||= {};
const modProm = Promise.resolve().then(()=>__turbopack_context__.i("[project]/src/instrumentation.ts [instrumentation-edge] (ecmascript)"));
modProm.catch(()=>{});
self._ENTRIES["middleware_instrumentation"] = new Proxy(modProm, {
    get (innerModProm, name) {
        if (name === 'then') {
            return (res, rej)=>innerModProm.then(res, rej);
        }
        let result = (...args)=>innerModProm.then((mod)=>(0, mod[name])(...args));
        result.then = (res, rej)=>innerModProm.then((mod)=>mod[name]).then(res, rej);
        return result;
    }
});
}),
"[project]/src/instrumentation.ts [instrumentation-edge] (ecmascript)", ((__turbopack_context__) => {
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
    if ("TURBOPACK compile-time truthy", 1) return;
    //TURBOPACK unreachable
    ;
    const registerNodeEnvGuard = undefined, enforceProductionSecrets = undefined;
    // G0.6 (GROUNDWORK-ROADMAP.md): validate the runtime-endpoint env SHAPE
    // (NEXT_PUBLIC_API_BASE_URL / _WS_URL / _APP_VARIANT, CORS_ALLOWED_ORIGINS,
    // CSP_* lists). Runs AFTER the vault load so explicit env wins. Warn-only
    // in dev/sandbox; throws in production (fail-fast on a broken split/native
    // deployment config) — see src/lib/config/env-schema.ts.
    const enforceRuntimeEnvShape = undefined;
}
}),
]);

//# sourceMappingURL=_1s0wgnupch4sb._.js.map