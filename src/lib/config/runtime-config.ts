// ============================================================================
// runtime-config (G0.1 — GROUNDWORK-ROADMAP.md "Origin & Endpoint Decoupling")
// ----------------------------------------------------------------------------
// ONE place that knows where the browser should send API requests and open the
// chat websocket. Until the split-hosting / native phases (G4/G5) are executed,
// the DEFAULTS reproduce today's sandbox topology byte-for-byte:
//
//   • apiBase ""            → every fetch stays same-origin RELATIVE ("/api/…")
//                             — the sandbox gateway rule (never an absolute
//                             URL with a port in the browser).
//   • wsUrl "/?XTransformPort=3003" → the Caddy gateway form the two socket
//                             call-sites hard-coded until now.
//   • appVariant "web"      → cookie + Bearer-bridge auth posture (unchanged).
//
// Split topology (G4):  NEXT_PUBLIC_API_BASE_URL=https://api.example.com
//                       NEXT_PUBLIC_WS_URL=wss://chat.example.com
// Native shell  (G5):   same vars pointing at the public API/chat hosts, plus
//                       NEXT_PUBLIC_APP_VARIANT=native (auth transport switch).
//
// NEXT_PUBLIC_* variables are inlined into the client bundle at BUILD time by
// Next.js (and read live from the dev-server process in dev) — the standard
// mechanism; no window sniffing happens here.
//
// SHAPE is validated at server boot (src/lib/config/env-schema.ts is wired into
// instrumentation.ts). There it is fail-fast in production; HERE an invalid
// value degrades to the default + one console warning so a typo can never
// brick the client bundle at runtime.
// ============================================================================

export type AppVariant = "web" | "native";

/** Validated/normalised absolute API origin — "" means same-origin (default). */
export const apiBase: string = (() => {
  const raw = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) {
    console.warn(
      `[runtime-config] NEXT_PUBLIC_API_BASE_URL="${raw}" is not an absolute http(s) URL — falling back to same-origin.`
    );
    return "";
  }
  return raw.replace(/\/+$/, "");
})();

/**
 * Prefix an app-relative API path with the configured base.
 * `path` MUST start with "/" (all call-sites pass "/api/…").
 * apiBase "" (default) returns the path unchanged → byte-identical to today.
 */
export function apiUrl(path: string): string {
  if (!path.startsWith("/")) {
    // Defensive: never produce a broken relative URL silently.
    console.warn(`[runtime-config] apiUrl() expects a "/…-relative path, got ${JSON.stringify(path)}`);
    return path;
  }
  return `${apiBase}${path}`;
}

/** Socket.io URL for the chat hub, resolved once at module load.
 *  Default: the sandbox gateway form (same-origin path + XTransformPort query),
 *  which Caddy re-forwards to the :3003 hub — the two call-sites
 *  (chat-presence.ts, chat-ui.tsx) hard-coded until G0. */
export const wsUrl: string = (() => {
  const raw = (process.env.NEXT_PUBLIC_WS_URL ?? "").trim();
  if (!raw) return "/?XTransformPort=3003";
  // Absolute override (wss://chat.example.com or https://… — socket.io accepts
  // http(s) URLs and upgrades) — used verbatim.
  if (/^(https?|wss?):\/\//i.test(raw)) return raw;
  // Same-origin path form (gateway style, must start with "/") — used verbatim.
  if (raw.startsWith("/")) return raw;
  console.warn(
    `[runtime-config] NEXT_PUBLIC_WS_URL="${raw}" is neither an absolute URL nor a "/…-relative path — falling back to the default gateway form.`
  );
  return "/?XTransformPort=3003";
})();

/** Deployment shape of THIS bundle: "web" (default) or "native" (Capacitor,
 *  G5 — drives the auth-transport switch documented in session-client.ts).
 *  Unknown values degrade to "web" + a warning rather than guessing. */
export const appVariant: AppVariant = (() => {
  const raw = (process.env.NEXT_PUBLIC_APP_VARIANT ?? "web").trim().toLowerCase();
  if (raw === "web" || raw === "native") return raw;
  if (raw) {
    console.warn(`[runtime-config] NEXT_PUBLIC_APP_VARIANT="${raw}" is not "web"|"native" — using "web".`);
  }
  return "web";
})();

/** True when this bundle is the native shell (G5). Convenience predicate. */
export const isNativeVariant: boolean = appVariant === "native";
