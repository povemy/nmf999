#!/usr/bin/env bun
// ============================================================================
// scripts/build-native.ts (G5.1 — GROUNDWORK-ROADMAP.md "Capacitor Native Shell")
// ----------------------------------------------------------------------------
// Builds the STATIC export (G3 BUILD_TARGET=static) in the NATIVE variant for
// the Capacitor webDir (out/).
//
// WHY a dedicated script instead of a bare `BUILD_TARGET=static … next build`:
//   • The native bundle needs NEXT_PUBLIC_API_BASE_URL / NEXT_PUBLIC_WS_URL
//     pointed at the LIVE host — but those are BUILD-time inlined and must
//     NOT leak into `.env` (the shared .env also feeds the web/server builds,
//     which stay same-origin/byte-identical while those vars are unset — the
//     G0/G3 dormancy contract). So the values live in `.env.native` (gitignored,
//     template at `.env.native.example`) and this script injects them ONLY
//     into the native build's environment.
//   • It validates shape before spending a build: API base must be absolute
//     https, WS must be absolute https/wss (socket.io upgrades https → wss).
//   • It pins NEXT_PUBLIC_APP_VARIANT=native + BUILD_TARGET=static so the
//     operator cannot accidentally ship the web variant.
//
// Usage:
//   1. cp .env.native.example .env.native   (fill your real domain)
//   2. bun run build:native                (== this script)
//   3. bunx cap sync                       (copies out/ into android/ + ios/)
//   4. build the native app (Android Studio / Xcode — see docs/native/README.md)
// ============================================================================

function fail(msg: string): never {
  console.error(`[build-native] ${msg}`);
  process.exit(1);
}

/** Minimal KEY=VALUE parser (.env style): comments (#), blank lines, optional
 *  surrounding quotes, `export` prefix tolerated. No interpolation — native
 *  builds want literal values, not a shell. */
async function parseEnvFile(path: string): Promise<Map<string, string>> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    fail(`missing ${path} — copy .env.native.example to .env.native and fill your live domain`);
  }
  const out = new Map<string, string>();
  const text = await file.text();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7) : line;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    let val = body.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (val !== "") out.set(key, val);
  }
  return out;
}

const envVars = await parseEnvFile(".env.native");

const apiBase = envVars.get("NEXT_PUBLIC_API_BASE_URL") ?? "";
const wsUrl = envVars.get("NEXT_PUBLIC_WS_URL") ?? "";

if (!/^https:\/\//i.test(apiBase)) {
  fail(`NEXT_PUBLIC_API_BASE_URL must be an absolute https:// URL (got ${JSON.stringify(apiBase)}) — the native shell only talks to TLS endpoints`);
}
if (!/^(https|wss):\/\//i.test(wsUrl)) {
  fail(`NEXT_PUBLIC_WS_URL must be an absolute https:// or wss:// URL (got ${JSON.stringify(wsUrl)}) — socket.io upgrades https → wss`);
}

console.log(`[build-native] API base: ${apiBase}`);
console.log(`[build-native] WS url:   ${wsUrl}`);
console.log("[build-native] variant:  native · target: static → out/");

const child = Bun.spawn(["bunx", "next", "build"], {
  stdout: "inherit",
  stderr: "inherit",
  env: {
    ...process.env,
    BUILD_TARGET: "static",
    NEXT_PUBLIC_APP_VARIANT: "native",
    NEXT_PUBLIC_API_BASE_URL: apiBase,
    NEXT_PUBLIC_WS_URL: wsUrl,
  },
});

const exitCode = await child.exited;
if (exitCode !== 0) fail(`next build exited with ${exitCode}`);

const outIndex = Bun.file("out/index.html");
if (!(await outIndex.exists())) {
  fail("build reported success but out/index.html is missing — inspect the next build output above");
}
console.log("[build-native] out/index.html present — next: `bunx cap sync` then build the native app (docs/native/README.md)");
