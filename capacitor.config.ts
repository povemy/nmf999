// ============================================================================
// capacitor.config.ts (G5.1 — GROUNDWORK-ROADMAP.md "Capacitor Native Shell")
// ----------------------------------------------------------------------------
// The native shell project config for the Android/iOS apps that wrap the static
// SPA export (G3 `BUILD_TARGET=static` → out/, wired via webDir below).
//
// WHY THIS FILE IS IN THE TYPE GATE: the §9.6 gate repair established that any
// root config compiled into the build/module graph (next.config.ts,
// tailwind-config precedent) must sit INSIDE tsconfig.ci.json's include — this
// file imports @capacitor/cli types and is loaded by `bunx cap` — the same
// blind-spot class stays closed here.
//
// ORIGIN CONTRACT (G0/G5.2 — what the CORS allowlist must contain):
//   • Android: server.androidScheme "https" (explicit here so the WebView
//     origin is deterministic regardless of Capacitor defaults) → the app's
//     requests originate from https://localhost.
//   • iOS: the Capacitor WKWebView always serves from capacitor://localhost.
//   → the API tier's CORS_ALLOWED_ORIGINS (src/proxy.ts G0.4 allowlist) and
//     the chat hub's CHAT_CORS_ALLOWED_ORIGINS must BOTH contain:
//         capacitor://localhost,https://localhost
//     The operators adds these two entries at native-launch day — see
//     docs/native/README.md + .env.example (G5 block).
//
// APP ID: io.nomofee.app is a PLACEHOLDER mirroring the domain used across the
// repo (nomofee.io). It is baked into the Android package name and the iOS
// bundle identifier at `cap add` time — decide it BEFORE store submission
// (renaming later is a manual migration; docs/native/store-prep.md).
// ============================================================================
import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "io.nomofee.app",
  appName: "NOMOFEE",
  // G3 static export target (scripts/build-native.ts writes here). out/ is
  // gitignored build output; `bunx cap sync` copies it into the native
  // projects (also gitignored — regenerated per sync, never committed).
  webDir: "out",
  // Deterministic Android WebView origin (https scheme = modern Capacitor
  // default; pinned explicitly because the CORS allowlist depends on it).
  server: {
    androidScheme: "https",
    // The native shell NEVER loads remote web content: the SPA bundle is
    // served from the local WebView origin, API/chat traffic is pure
    // fetch/WebSocket to NEXT_PUBLIC_* endpoints (G0 seams).
  },
  android: {
    allowMixedContent: false,
  },
  plugins: {
    SplashScreen: {
      // DURATION POLICY (G5.4): a splash should NOT be a fixed-time gate — it
      // hides the moment the app shell reports ready (notifyNativeShellReady,
      // app-root: shopper surface mounts ~1-1.5 s on typical hardware).
      // launchShowDuration is only the NEVER-STUCK fallback: 2 s is the
      // deliberate choice (2.5 s previously) — under the UX-safe <2-3 s cap,
      // and if the WebView is slower than that the user still gets a
      // functioning app instead of a frozen static image.
      launchShowDuration: 2000,
      launchAutoHide: true,
      backgroundColor: "#0b2229", // brand dark (layout.tsx themeColor)
      showSpinner: false,
      // Immersive launch: no status bar over the full-bleed dark artwork;
      // shell.ts re-pins the status bar to the SAME brand dark while the app
      // is still booting behind the splash, then flips it to the UI theme
      // exactly when the splash hides — one seamless dark-to-theme transition
      // ("status bar loading" contract, G5.4).
      splashImmersive: true,
      // splashFullScreen stays false: the iOS imageset is a letterboxed
      // 2732 square (scripts/generate-native-splash.ts) — stretching it
      // full-screen would distort the icon/wordmark band.
      // Artwork: native-assets/splash-master.png (AI-generated: brand dark
      // field, golden bag line-art, NOMOFEE wordmark, cyan glow, subtle
      // dimmed Malaysian-flag crescent/star double-exposure watermark).
    },
  },
};

export default config;
