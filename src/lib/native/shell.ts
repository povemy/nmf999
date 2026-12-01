// ============================================================================
// shell.ts (G5.2 + G5.4 — GROUNDWORK-ROADMAP.md "Capacitor Native Shell")
// ----------------------------------------------------------------------------
// The native shell glue: hardware Back, status bar, splash screen. Called ONCE
// from src/components/app-root.tsx on mount.
//
// DORMANCY CONTRACT (mirrors pwa.ts / the G0-G4 posture):
//   • web variant (NEXT_PUBLIC_APP_VARIANT unset — the default) →
//     initNativeShell() returns immediately; every @capacitor/* import below
//     is DYNAMIC and sits inside that guard, so the web bundle never even
//     downloads the plugin chunks (turbopack code-splits dynamic imports;
//     the web build's byte-identity contract is preserved at runtime).
//   • native variant but running in a plain browser (previewing the native
//     build on the web dev server) → Capacitor.isNativePlatform() is false →
//     every plugin call degrades to a no-op. Nothing throws.
//   • Every plugin call is individually try/catch'd: silent failure, the
//     app's functionality NEVER depends on the shell glue (progressive
//     enhancement, exactly like the service worker).
//
// Hardware-Back decision chain (see back-event.ts for the other half):
//   1. requestNativeBack() → some component consumed it (cart drawer /
//      shopper viewStack) → done.
//   2. Current history entry carries a "nomofee*" sentinel key (dialog /
//      checkout C2.x pattern — generalized, zero per-component code) →
//      window.history.back() → the app's popstate handlers close/step.
//   3. Root reached → double-press-to-exit (2.5 s window), then App.exitApp().
// ============================================================================

import { toast } from "sonner";
import { isNativeVariant } from "@/lib/config/runtime-config";
import { requestNativeBack, hasNomofeeHistoryMarker } from "./back-event";

/** Double-press-to-exit window (ms). First Back at root arms the prompt;
 *  a second Back inside the window exits, outside it re-arms. */
const EXIT_REARM_MS = 2500;

let shellInited = false;
let exitArmedAt = 0;
let splashHidden = false;

/** Splash-hide subscribers (set by initNativeShell's status-bar boot phase;
 * fired once by notifyNativeShellReady). Empty until the shell inits. */
const onSplashHidden: Array<() => void> = [];

/** One-shot native shell bootstrap — no-op on the web variant. */
export async function initNativeShell(): Promise<void> {
  if (typeof window === "undefined" || !isNativeVariant || shellInited) return;
  shellInited = true;

  try {
    const [{ Capacitor }, appMod, statusBarMod, splashMod] = await Promise.all([
      import("@capacitor/core"),
      import("@capacitor/app"),
      import("@capacitor/status-bar"),
      import("@capacitor/splash-screen"),
    ]);
    // Variant says native but the runtime is a plain browser (e.g. previewing
    // the native bundle on the dev server) → plugins would polyfill to no-ops,
    // but registering listeners there is pointless; keep it a clean no-op.
    if (typeof Capacitor.isNativePlatform === "function" && !Capacitor.isNativePlatform()) return;

    const { App } = appMod;
    const { StatusBar, Style } = statusBarMod;

    // ---- G5.3: global hardware-back handler --------------------------------
    void App.addListener("backButton", () => {
      try {
        // (1) Let the app's component tree consume it (cart drawer, viewStack).
        if (requestNativeBack()) return;

        // (2) A "nomofee*" sentinel entry is current — the C2.x dialog /
        //     checkout popstate pattern owns this Back press.
        if (hasNomofeeHistoryMarker(window.history.state)) {
          window.history.back();
          return;
        }

        // (3) Root: double-press-to-exit.
        const now = Date.now();
        if (exitArmedAt > 0 && now - exitArmedAt < EXIT_REARM_MS) {
          exitArmedAt = 0;
          void App.exitApp();
        } else {
          exitArmedAt = now;
          toast("Press back again to exit", { duration: EXIT_REARM_MS });
        }
      } catch {
        /* never crash the WebView on Back — degrade to no-op */
      }
    });

    // ---- G5.4: status bar follows the app theme -----------------------------
    // The app toggles `dark` on <html> (next-themes); the status bar icons
    // must invert with it (Style.Dark = dark background = light icons).
    // iOS additionally overlays the WebView under the bar so the G1.1
    // viewportFit:cover + env(safe-area-inset-*) padding paints correctly.
    //
    // BOOT PHASE ("status bar loading", splash-art work order): while the
    // splash is still up (splashHidden === false) the bar is PINNED to the
    // splash's brand dark — matching the full-bleed artwork (capacitor.config
    // splashImmersive hides the bar entirely on Android during the launch
    // image, so this pin mainly covers the reveal window) — then re-applied
    // from the live theme the moment notifyNativeShellReady() hides the
    // splash. One seamless dark-artwork → themed-app transition, no white
    // flash between splash hide and theme observer fire.
    try {
      const themeColors = { dark: "#0b2229", light: "#fafeff" } as const;
      const applyStatusBar = (dark: boolean) => {
        const effectiveDark = splashHidden ? dark : true;
        void StatusBar.setStyle({ style: effectiveDark ? Style.Dark : Style.Light }).catch(() => {});
        void StatusBar.setBackgroundColor({
          color: effectiveDark ? themeColors.dark : themeColors.light,
        }).catch(() => {});
      };
      const root = document.documentElement;
      applyStatusBar(root.classList.contains("dark"));
      const observer = new MutationObserver(() => applyStatusBar(root.classList.contains("dark")));
      observer.observe(root, { attributes: true, attributeFilter: ["class"] });
      // notifyNativeShellReady (below) re-applies the THEME style on splash
      // hide — the observer only reacts to later class flips.
      onSplashHidden.push(() => applyStatusBar(root.classList.contains("dark")));

      if (Capacitor.getPlatform() === "ios") {
        // Edge-to-edge: content draws under the bar; the CSS safe-area
        // insets (already used by 6 components) keep it clear.
        void StatusBar.setOverlaysWebView({ overlay: true }).catch(() => {});
      }
    } catch {
      /* progressive enhancement — silent failure */
    }

    // Splash: the actual hide is driven by app readiness (notifyNativeShellReady
    // from app-root when me.loaded flips true / shopper mounts). capacitor.config.ts
    // keeps a 2 s launchShowDuration auto-hide as the never-stuck fallback.
    // (No splashHidden re-arm here: init is one-shot and the flag must survive
    // a ready-signal that races this async bootstrap.)
    void splashMod; // (module resolved; hide is timing-driven below)
  } catch {
    /* plugin module unavailable (e.g. web preview with native variant) — no-op */
  }
}

/** Hide the native splash screen once the app shell reports ready (app-root:
 *  `me.loaded` / shopper-surface mount). Idempotent; the config's 2 s
 *  launchShowDuration is the fallback if this never fires. Fires the
 *  splash-hide subscribers (status bar flips from the pinned splash-brand
 *  dark to the live UI theme at the exact transition moment). No-op on the
 *  web variant. */
export async function notifyNativeShellReady(): Promise<void> {
  if (!isNativeVariant || splashHidden) return;
  splashHidden = true;
  for (const cb of onSplashHidden.splice(0)) {
    try {
      cb();
    } catch {
      /* a subscriber failing must never block the hide chain */
    }
  }
  try {
    const { SplashScreen } = await import("@capacitor/splash-screen");
    await SplashScreen.hide({ fadeOutDuration: 250 });
  } catch {
    /* progressive enhancement — the auto-hide fallback covers it */
  }
}
