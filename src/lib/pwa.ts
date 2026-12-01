// ============================================================================
// pwa.ts (G1.3 — GROUNDWORK-ROADMAP.md "PWA baseline") — SW registration.
// ----------------------------------------------------------------------------
// Registration profile is chosen by NODE_ENV (baked at build; dev server runs
// NODE_ENV=development):
//   dev  → /sw.js?mode=dev   — the SW caches NOTHING (Turbopack HMR safety),
//                              but the install/activate/offline-shell cycle is
//                              fully exercisable on the dev server.
//   prod → /sw.js            — app-shell precache + runtime asset caching
//                              (see public/sw.js).
//
// UPDATE FLOW (both modes): when a new SW finishes installing while an old one
// controls the page, a toast offers Reload; the click posts SKIP_WAITING and
// the reload fires once on controllerchange (guarded against loops).
//
// Silent-failure contract: registration problems are logged to the console
// and swallowed — the app's functionality NEVER depends on the SW. It is a
// progressive enhancement, not a load-bearing layer.
// ============================================================================
"use client";

import { toast } from "sonner";
import { isNativeVariant } from "@/lib/config/runtime-config";

const UPDATE_HINT_KEY = "sm_pwa_reload_flag";

/** Register the service worker — immediately when the document is already
 *  fully loaded (hot reloads / re-mounts where `load` fired before this
 *  effect ran — a bare addEventListener("load") would never fire), otherwise
 *  after the load event (zero main-thread cost during first paint).
 *
 *  G6 (preview-sandbox fix): in an iframe sandboxed WITHOUT allow-same-origin
 *  (the platform's preview panel), reading `navigator.serviceWorker` itself
 *  throws a SYNCHRONOUS SecurityError ("service worker is disabled because
 *  the context is sandboxed…") — the register() promise's .catch can never
 *  engage, and the exception escaped the AppRoot mount effect, unmounting
 *  the whole app to the builtin "This page couldn't load" error page (the
 *  final layer of the "content lost, only the top bar" bug). The entire
 *  registration path is now try/catch'd: the SW is a progressive
 *  enhancement — it must NEVER be load-bearing for the app rendering. */
export function registerServiceWorker(): void {
  if (typeof window === "undefined") return;
  try {
    if (!("serviceWorker" in navigator)) return;
    // G5 (Capacitor shell): the native app serves the SPA from the local
    // WebView origin (bundled by `cap sync`) — the service worker is a
    // browser-installability/offline concern and is deliberately web-only.
    // Capacitor WebViews have partial/no SW support over their custom schemes;
    // skipping registration keeps the native build deterministic.
    if (isNativeVariant) return;
  } catch {
    return; // sandboxed context (opaque origin) — SW unavailable, never fatal
  }

  const isDev = process.env.NODE_ENV !== "production";
  const swUrl = isDev ? "/sw.js?mode=dev" : "/sw.js";

  const start = () => {
    try {
      navigator.serviceWorker
        .register(swUrl, { scope: "/" })
        .then((registration) => {
          watchForUpdates(registration);
          // Cheap opportunistic update check whenever the app returns to focus
          // (browser already caches the script bytes; update() re-fetches with
          // cache-bypass only on a new SW version) — throttled to once/hour.
          let lastCheck = 0;
          const onVisible = () => {
            if (document.visibilityState !== "visible") return;
            const now = Date.now();
            if (now - lastCheck < 3_600_000) return;
            lastCheck = now;
            void registration.update().catch(() => {});
          };
          document.addEventListener("visibilitychange", onVisible);
        })
        .catch((err) => {
          console.info("[pwa] service worker registration skipped:", err?.message ?? err);
        });
    } catch (err) {
      // Property access / sandboxed-context rejection BEFORE the promise exists.
      console.info("[pwa] service worker registration skipped:", err instanceof Error ? err.message : err);
    }
  };

  if (document.readyState === "complete") {
    start();
  } else {
    window.addEventListener("load", start, { once: true });
  }
}

/** Toast-driven staged update: waiting worker → user Reload → SKIP_WAITING →
 *  one-shot controllerchange reload. */
function watchForUpdates(registration: ServiceWorkerRegistration): void {
  const onInstalling = () => {
    const installing = registration.installing;
    if (!installing) return;
    installing.addEventListener("statechange", () => {
      if (installing.state !== "installed") return;
      // A controller exists only when an OLD worker is active — i.e. this
      // install is an UPDATE, not the first activation.
      if (!navigator.serviceWorker.controller) return;
      toast("Update available", {
        description: "A new version of NOMOFEE is ready to load.",
        duration: Infinity,
        action: {
          label: "Reload",
          onClick: () => {
            try {
              sessionStorage.setItem(UPDATE_HINT_KEY, "1");
            } catch {
              /* storage blocked — reload anyway */
            }
            // Both a waiting AND an active registration may carry the
            // installing reference; message whichever is waiting.
            (registration.waiting ?? installing).postMessage("SKIP_WAITING");
          },
        },
      });
    });
  };

  registration.addEventListener("updatefound", onInstalling);
  if (registration.installing) onInstalling();

  // One-shot reload when the new controller takes over — only when the user
  // consented via the toast (flag), so background updates never yank the app.
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    let consented = false;
    try {
      consented = sessionStorage.getItem(UPDATE_HINT_KEY) === "1";
      sessionStorage.removeItem(UPDATE_HINT_KEY);
    } catch {
      consented = false;
    }
    if (consented) window.location.reload();
  });
}
