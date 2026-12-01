// ============================================================================
// sw.js — NOMOFEE service worker (G1.3, GROUNDWORK-ROADMAP.md "PWA baseline")
// ----------------------------------------------------------------------------
// Hand-rolled (no Workbox): small, auditable, and dev-safe.
//
// MODES — the registration URL decides (src/lib/pwa.ts):
//   /sw.js?mode=dev   → DEV profile: caches NOTHING (Turbopack HMR bundles
//                       must never be served from cache); the ONLY behaviour
//                       is the offline navigation fallback to /offline.html,
//                       so the install/activate/offline cycle is exercisable
//                       on the dev server.
//   /sw.js            → PRODUCTION profile: app-shell precache + runtime
//                       asset caching, as below.
//
// HARD RULES (both modes):
//   • /api/** is NEVER intercepted and NEVER cached — data freshness is the
//     product; the app degrades to error envelopes on its own. Only the
//     navigation shell falls back offline.
//   • No cross-origin responses are cached or synthesized.
//   • WebSocket traffic is not seen by the fetch handler (not intercepted).
//
// UPDATE FLOW — classic staged rollout: a new SW (different precache list or
// script bytes) installs side-by-side, enters "waiting"; the page (pwa.ts)
// toasts "Update available"; the user's Reload posts SKIP_WAITING; the new
// SW activates, old caches are dropped, and the page reloads once.
// ============================================================================

const VERSION = "nomofee-g1-v1";
const IS_DEV = new URL(self.location.href).searchParams.get("mode") === "dev";
const SHELL_CACHE = `${VERSION}-shell`;
const RUNTIME_CACHE = `${VERSION}-runtime`;

/** Immutable, same-origin app-shell assets (production profile only). */
const SHELL_ASSETS = [
  "/",
  "/offline.html",
  "/manifest.webmanifest",
  "/logo.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-192.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

/** Runtime cache cap — oldest entries evicted beyond this (public product
 *  imagery is unbounded; the SW must not become a disk leak). */
const RUNTIME_CACHE_MAX_ENTRIES = 80;

// ---------------------------------------------------------------- install
self.addEventListener("install", (event) => {
  beacon("install-start dev=" + IS_DEV);
  const precache = IS_DEV ? ["/offline.html"] : SHELL_ASSETS;
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => {
        beacon("cache-opened");
        return Promise.allSettled(
          precache.map((url) =>
            cache.add(url).then(
              () => beacon("precached " + url),
              (err) => beacon("precache-failed " + url + " :: " + (err && err.message ? err.message : String(err)))
            )
          )
        );
      })
      .then(() => {
        beacon("install-done");
        return self.skipWaiting();
      })
  );
});

// ---------------------------------------------------------------- activate
self.addEventListener("activate", (event) => {
  const keep = new Set([SHELL_CACHE, RUNTIME_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((names) => Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// ---------------------------------------------------------------- helpers
function isHttpGet(request) {
  return request.method === "GET";
}

function sameOriginHttp(url) {
  return url.origin === self.location.origin && (url.protocol === "https:" || url.protocol === "http:");
}

/** Cache-first is only safe for content whose URL is content-addressed or
 *  deployment-stable: hashed /_next/static chunks and public/ assets. */
function isCacheableAsset(url) {
  const p = url.pathname;
  return (
    p.startsWith("/_next/static/") ||
    p.startsWith("/_next/image") ||
    p.startsWith("/products/") ||
    p.startsWith("/gen/") ||
    p.startsWith("/stores/") ||
    p.startsWith("/banners/") ||
    p.startsWith("/icons/") ||
    p === "/logo.svg"
  );
}

async function trimRuntimeCache() {
  const cache = await caches.open(RUNTIME_CACHE);
  const keys = await cache.keys();
  if (keys.length <= RUNTIME_CACHE_MAX_ENTRIES) return;
  // cache.keys() returns keys in insertion order per spec implementation —
  // evicting from the front drops the least-recently-added entries.
  const excess = keys.length - RUNTIME_CACHE_MAX_ENTRIES;
  await Promise.all(keys.slice(0, excess).map((k) => cache.delete(k)));
}

async function cacheFirst(request) {
  const cache = await caches.open(RUNTIME_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response && (response.ok || response.type === "opaque")) {
    const put = cache.put(request, response.clone());
    const trim = trimRuntimeCache();
    await Promise.all([put, trim]).catch(() => {});
  }
  return response;
}

async function navigationHandler(request) {
  try {
    // Network-first: the shell HTML must always reflect the live deployment
    // (single-route SPA — "/" IS the app).
    const response = await fetch(request);
    if (response && response.ok && !IS_DEV) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put("/", response.clone()).catch(() => {});
    }
    return response;
  } catch {
    // Offline: precached shell, then the static fallback page.
    const shell = await caches.match("/");
    if (shell) return shell;
    const offline = await caches.match("/offline.html");
    if (offline) return offline;
    return new Response("NOMOFEE is offline", {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
}

// ---------------------------------------------------------------- fetch
self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (!isHttpGet(request)) return;

  const url = new URL(request.url);
  if (!sameOriginHttp(url)) return;

  // HARD RULE: the API surface is never intercepted — freshness is delegated
  // to the app's own error handling. (Also keeps socket.io polling alone.)
  if (url.pathname.startsWith("/api/")) return;

  if (request.mode === "navigate") {
    event.respondWith(navigationHandler(request));
    return;
  }

  if (IS_DEV) return; // dev: cache nothing (HMR-safe); offline nav still works

  if (isCacheableAsset(url)) {
    event.respondWith(cacheFirst(request));
  }
  // Everything else (same-origin GETs that are not shell/asset/api — e.g.
  // robots.txt, misc endpoints): plain network, untouched.
});

// ---------------------------------------------------------------- messaging
self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});

/** Debug beacon — see install handler. Phase markers are strings. */
function beacon(payload) {
  try {
    self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then((cs) => {
      for (const c of cs) c.postMessage({ type: "SW_DEBUG", payload });
    });
  } catch {
    /* never break anything for a debug beacon */
  }
}
