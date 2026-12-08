import type { Metadata, Viewport } from "next";
import { Plus_Jakarta_Sans, Geist_Mono, Rajdhani, Orbitron } from "next/font/google";
import "./globals.css";
import { Toaster } from "@/components/ui/toaster";

const jakartaSans = Plus_Jakarta_Sans({
  variable: "--font-jakarta",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// HUD console fonts (Admin Update Center "System Health Status" dashboard —
// futuristic sci-fi framing per operator design reference 2026-12-09).
// Rajdhani: tabular, squared techno sans for labels/values/tabs.
// Orbitron: wide display face for the angular title banner only.
const rajdhani = Rajdhani({
  variable: "--font-hud",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
});

const orbitron = Orbitron({
  variable: "--font-hud-display",
  subsets: ["latin"],
  weight: ["500", "700", "800"],
});

// ============================================================================
// G6.8 (preview-sandbox self-heal) — INLINE HYDRATION WATCHDOG, WRITE-RECOVERY.
// ----------------------------------------------------------------------------
// The recurring preview-panel regression ("only the header/footer, middle
// blank, looks like it is loading forever"). Layer timeline:
//   G6.4c — probe-gated reloads (server-alive check before each reload);
//   G6.7  — dual-probe classification: API-dead vs delivery-stall vs
//           genuinely stuck; budget preserved; state-nuke on final reload;
//   G6.7b — chunk-CLASS probe (1.4 MB incompressible /public/__wd-chunk-
//           probe.js): the 7th-recurrence episode (?_smhr=1..4 burned)
//           proved small probes pass the preview proxy while ~1 MB dev
//           chunks stall, so delivery stalls must be probed at chunk class.
//           Stall→healthy transition fires a recovery reload with a RESET
//           budget, capped at 3 (flap-proof).
//   G6.8  — WRITE-RECOVERY, the missing piece. All probe layers classify
//           with fetch(); the one request class fetch cannot see is the
//           NAVIGATION DOCUMENT itself: in dev, hydration waits for the
//           Flight payload stream to CLOSE, and the preview proxy chain
//           intermittently holds the stream tail (server completes every
//           document in ~40 ms — dev.log — yet the tab never finishes).
//           Every reload re-enters the same stall. Answer: fetch() the page
//           as a COMPLETE body (fetch provably works in a stalled tab —
//           every probe passes), validate it ends with </html>, and write
//           it into a FRESH-REALM same-origin iframe (about:blank) filling
//           the viewport. A document.write INTO THE STALLED WINDOW ITSELF
//           is provably insufficient: the realm's module map already
//           evaluated the app bundles (modules never re-execute) and the
//           stale partial __next_f flight state corrupts the new payload —
//           verified live: markup painted, React never booted. The iframe
//           gets a brand-new realm: fresh module map, fresh __next_f, its
//           own watchdog instance; only the chunk requests touch the
//           network, and the iframe's own watchdog handles those stalls.
// Decision tree (not hydrated at a check): API dead → waiting banner
// (reactive reload on recovery); static OR chunk probe dead → delivery-
// stall banner (budget preserved, reactive recovery armed); ALL healthy →
// write-recovery FIRST; its fallback chain = G6.7b transition reload →
// budgeted reload (nuke on final fast) → terminal banner.
// Banner persists per class (never a silent terminal) with actionable
// guidance; classification changes console.info'd for forensics. One-shot
// guard, 12 s extension for genuinely slow streaming documents, ?sf=
// params preserved, AppRoot clears the marker once hydrated, guarded
// everywhere so the watchdog itself can never throw. Identical in dev,
// prod and the static native export.
// ============================================================================
const HYDRATION_WATCHDOG_SCRIPT = `(function () {
  "use strict";
  try {
    if (window.__smWatchdog) return;
    window.__smWatchdog = true;
    window.__smWriting = false;
  } catch (e) {
    return;
  }
  function retryCount() {
    try {
      var v = new URL(window.location.href).searchParams.get("_smhr");
      var n = v ? parseInt(v, 10) : 0;
      return isFinite(n) && n > 0 ? n : 0;
    } catch (e) {
      return 0;
    }
  }
  // G6.9 (terminal self-heal) — episode staleness. The _smt timestamp tags the
  // RELOAD episode the _smhr counter belongs to. A tab whose URL still
  // carries _smhr=6&_smt=<old> must not re-enter terminal on every F5: a load
  // minutes after the episode is a NEW episode (the edge outage that burned
  // the budget is over — the probes are green). Stale markers are stripped
  // from the URL and every budget resets.
  var STALE_EPISODE_MS = 600000;
  function episodeStale() {
    try {
      var t = new URL(window.location.href).searchParams.get("_smt");
      var n = t ? parseInt(t, 10) : 0;
      return isFinite(n) && n > 0 && Date.now() - n > STALE_EPISODE_MS;
    } catch (e) {
      return false;
    }
  }
  // Fast budget: 3 reloads, each PROBE-VERIFIED (path alive) before firing.
  var MAX_AUTO_RELOADS = 3;
  // Long-outage budget: hard cap 6 — banner-phase reloads reactively (the
  // moment a probe succeeds), never on a blind timer; past 6, manual only.
  var MAX_TOTAL_RELOADS = 6;
  var PROBE_EVERY_MS = 5000;
  var PROBE_TIMEOUT_MS = 4000;
  // PHASE-7 (master preview-stability task) — bounded EXPONENTIAL BACKOFF with
  // jitter replaces the fixed reload gap for BUDGETED retries. A fixed-gap
  // reload metronome re-requests the same large chunks while the proxy
  // episode is still active: visible refresh churn for the user AND
  // duplicate large transfers through the stalling edge. Schedule indexed by
  // the NEXT attempt number (1-based): ~5 s, ~10 s, ~20 s, ~40 s, capped at
  // 40 s; each delay jittered ×0.75–1.25 so many stuck tabs never
  // synchronize into a synchronized herd against the edge. Budgets stay
  // strict (MAX_AUTO_RELOADS / MAX_TOTAL_RELOADS unchanged) — the schedule
  // only spaces retries. Reactive (stall-cleared) recovery reloads keep the
  // plain floor below: they fire ONCE when health returns, never repeatedly.
  var BACKOFF_SCHEDULE_MS = [5000, 10000, 20000, 40000];
  var MIN_RELOAD_GAP_MS = 10000;
  function backoffGapFor(nextAttempt) {
    var idx = nextAttempt - 1;
    if (idx < 0) idx = 0;
    if (idx >= BACKOFF_SCHEDULE_MS.length) idx = BACKOFF_SCHEDULE_MS.length - 1;
    return Math.round(BACKOFF_SCHEDULE_MS[idx] * (0.75 + Math.random() * 0.5));
  }
  var PROBE_PATH = "/api/sf/app-config";
  // G6.7: static-delivery probe — a REAL static asset fetched over the same
  // delivery class as the app's JS chunks. Small no-store API calls can
  // pass while chunk/document delivery stalls (6th recurrence signature);
  // this probe discriminates that stall from a genuinely stuck load.
  var STATIC_PROBE_PATH = "/icons/icon-192.png";
  // G6.7b: chunk-class probe — ~1.1 MB incompressible JS over public/, the
  // same transfer class as the app's dev chunks (react-dom dev = 1.05 MB).
  // THIS is the probe that actually catches the preview proxy's
  // large-transfer stalls; the small probes above stay for total-death and
  // fast-fail classification.
  var CHUNK_PROBE_PATH = "/__wd-chunk-probe.js";
  var CHUNK_PROBE_TIMEOUT_MS = 8000;
  var lastClass = "";
  function note(cls) {
    if (cls === lastClass) return;
    lastClass = cls;
    try {
      console.info("[watchdog] " + cls);
    } catch (e) {}
  }
  function reloadOnce(nextAttempt) {
    try {
      var u = new URL(window.location.href);
      u.searchParams.set("_smhr", String(nextAttempt));
      u.searchParams.set("_smt", String(Date.now()));
      window.location.replace(u.href);
    } catch (e) {
      try {
        window.location.reload();
      } catch (e2) {}
    }
  }
  // G6.9: clean-reload helper — strips the watchdog's own markers so the
  // fresh load starts with a FULL budget (used by the terminal self-heal).
  function cleanReload() {
    try {
      var u = new URL(window.location.href);
      u.searchParams.delete("_smhr");
      u.searchParams.delete("_smt");
      u.searchParams.delete("_smstall");
      window.location.replace(u.href);
    } catch (e) {
      try {
        window.location.reload();
      } catch (e2) {}
    }
  }
  function removeBanner() {
    try {
      var el = document.getElementById("sm-stalled-banner");
      if (el && el.parentNode) el.parentNode.removeChild(el);
    } catch (e) {}
  }
  function setBannerText(text) {
    try {
      var el = document.getElementById("sm-stalled-banner");
      if (!el) return;
      var s = el.querySelector("span");
      if (s) s.textContent = text;
    } catch (e) {}
  }
  function ensureBanner() {
    try {
      if (document.getElementById("sm-stalled-banner")) return;
      var d = document.createElement("div");
      d.id = "sm-stalled-banner";
      d.setAttribute("role", "status");
      d.setAttribute("aria-live", "polite");
      d.style.cssText =
        "position:fixed;left:50%;transform:translateX(-50%);bottom:max(16px,env(safe-area-inset-bottom));z-index:2147483647;display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:center;text-align:center;max-width:min(92vw,560px);background:#0b2229;color:#e6f4f1;padding:10px 14px;border-radius:12px;font:500 14px/1.4 system-ui,-apple-system,'Segoe UI',sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.35)";
      var s = document.createElement("span");
      s.textContent = "The app did not finish loading.";
      var b = document.createElement("button");
      b.type = "button";
      b.textContent = "Reload";
      b.style.cssText =
        "appearance:none;background:#14b8a6;color:#02231f;border:0;border-radius:8px;padding:8px 14px;font:600 13px/1 system-ui,sans-serif;cursor:pointer;flex:none";
      b.addEventListener("click", function () {
        try {
          var u = new URL(window.location.href);
          u.searchParams.delete("_smhr");
          u.searchParams.delete("_smt");
          window.location.replace(u.href);
        } catch (e) {
          window.location.reload();
        }
      });
      d.appendChild(s);
      d.appendChild(b);
      (document.body || document.documentElement).appendChild(d);
    } catch (e) {}
  }
  // G6.7: last-resort client-state nuke on the FINAL fast reload. Legacy or
  // corrupt localStorage / sessionStorage / CacheStorage written by older
  // app versions can break loading in ways a plain reload never fixes.
  // HttpOnly session cookies are unreachable from JS — signed-in users
  // stay signed in; everything dropped here is re-creatable on next load.
  function nukeClientState() {
    try {
      window.localStorage.clear();
    } catch (e) {}
    try {
      window.sessionStorage.clear();
    } catch (e) {}
    try {
      if (window.caches && window.caches.keys) {
        window.caches.keys().then(function (keys) {
          for (var i = 0; i < keys.length; i++) {
            try {
              window.caches.delete(keys[i]);
            } catch (e) {}
          }
        }).catch(function () {});
      }
    } catch (e) {}
    note("client state cleared before final fast reload");
  }
  // G6.7: probe factory — one in-flight guard per probe path. Resolves TRUE
  // only when a real network round-trip to the app's own origin completes
  // inside the per-probe timeout. No fetch() (ancient engines) → assume alive.
  function makeProber(timeoutMs) {
    var inflight = false;
    return function (path, cb) {
      try {
        if (typeof fetch !== "function") {
          cb(true);
          return;
        }
        if (inflight) return;
        inflight = true;
        var settled = false;
        var ctl = null;
        try {
          ctl = new AbortController();
        } catch (e2) {
          ctl = null;
        }
        var finish = function (ok) {
          if (settled) return;
          settled = true;
          inflight = false;
          try {
            if (ctl) ctl.abort();
          } catch (e3) {}
          cb(ok);
        };
        var timer = window.setTimeout(function () {
          finish(false);
        }, timeoutMs);
        var opts = { cache: "no-store" };
        try {
          if (ctl) opts.signal = ctl.signal;
        } catch (e4) {}
        fetch(path + "?_smp=" + String(Date.now()) + String(Math.floor(Math.random() * 1000000)), opts)
          .then(function () {
            finish(true);
          })
          .catch(function () {
            finish(false);
          });
      } catch (e) {
        inflight = false;
        cb(true);
      }
    };
  }
  var probeApi = makeProber(PROBE_TIMEOUT_MS);
  var probeStatic = makeProber(PROBE_TIMEOUT_MS);
  var probeChunk = makeProber(CHUNK_PROBE_TIMEOUT_MS);
  var lastNavAt = Date.now();
  var lastReloadAt = 0;
  // G6.8: consecutive-FAILED write-recovery counter (sessionStorage-bound).
  // One per failed attempt; reset to 0 on ANY healthy hydration — successful
  // recoveries never consume the budget; 3 consecutive failures fall back
  // to the reload chain permanently for this tab session.
  function readWrCap() {
    try {
      var n = parseInt(window.sessionStorage.getItem("_smwrc") || "0", 10);
      return isFinite(n) && n > 0 ? n : 0;
    } catch (e) {
      return 0;
    }
  }
  function bumpWrCap() {
    try {
      window.sessionStorage.setItem("_smwrc", String(readWrCap() + 1));
    } catch (e) {}
  }
  function resetWrCap() {
    try {
      if (readWrCap() > 0) window.sessionStorage.setItem("_smwrc", "0");
    } catch (e) {}
  }
  var WR_MAX_ATTEMPTS = 3;
  var WR_FETCH_TIMEOUT_MS = 8000;
  // G6.8: WRITE-RECOVERY — the primary all-healthy stuck-load response.
  // fetch() the page as a complete body (provable in a stalled tab: every
  // probe passes), then document.open()/write()/close() re-parses the full
  // HTML in place — scripts re-execute, React hydrates, no stream left to
  // stall, no reload gamble. done(true) = recovery document written (its
  // own fresh watchdog instance owns the tab); done(false) = caller falls
  // back to the G6.7b transition / budgeted reload chain.
  window.__smRecover = function (done) {
    try {
      if (typeof fetch !== "function") {
        done(false);
        return;
      }
      if (readWrCap() >= WR_MAX_ATTEMPTS) {
        note("write-recovery capped (" + WR_MAX_ATTEMPTS + " consecutive failures) — reload fallback");
        done(false);
        return;
      }
      window.__smWriting = true; // disarm any older watchdog instance during the fetch
      var url = null;
      try {
        var u = new URL(window.location.href);
        // watchdog-internal params must never poison the recovery copy
        // (_smstall is the dev-only server-side stall hook — a recovery
        // fetch that carries it would fetch another stalled document)
        u.searchParams.delete("_smhr");
        u.searchParams.delete("_smt");
        u.searchParams.delete("_smstall");
        u.searchParams.set("_smrc", String(Date.now()) + String(Math.floor(Math.random() * 1000000)));
        url = u.href;
      } catch (e) {
        url = PROBE_PATH;
      }
      note("write-recovery armed — fetching complete document copy");
      var settled = false;
      var ctl = null;
      try {
        ctl = new AbortController();
      } catch (e2) {
        ctl = null;
      }
      var opts = { cache: "no-store" };
      try {
        if (ctl) opts.signal = ctl.signal;
      } catch (e3) {}
      var to = window.setTimeout(function () {
        if (settled) return;
        settled = true;
        try {
          if (ctl) ctl.abort();
        } catch (e4) {}
        window.__smWriting = false;
        bumpWrCap();
        note("write-recovery timed out — falling back to reload");
        done(false);
      }, WR_FETCH_TIMEOUT_MS);
      fetch(url, opts)
        .then(function (res) {
          if (settled) return null;
          if (!res.ok) throw new Error("status " + res.status);
          return res.text();
        })
        .then(function (html) {
          if (settled) return;
          settled = true;
          window.clearTimeout(to);
          // NOTE: backslashes MUST be double-escaped here — this code lives
          // inside a TS template literal, where \s collapses to "s" and \/
          // collapses to "/" (the "Invalid regular expression flags" bug
          // that silently killed the whole watchdog once before).
          if (!html || html.length < 500 || !/<\\/html>\\s*$/i.test(html)) {
            window.__smWriting = false;
            bumpWrCap();
            note("write-recovery body incomplete (" + (html ? html.length : 0) + " chars, missing </html>) — falling back to reload");
            done(false);
            return;
          }
          bumpWrCap();
          try {
            window.clearInterval(window.__smWatchdogTimer);
          } catch (e5) {}
          window.__smWatchdog = false;
          window.__smHydrated = false;
          try {
            // G6.8: fresh-realm recovery frame. A document.write into THIS
            // window cannot revive a module-based app: the realm's module
            // map already evaluated every app bundle (modules never
            // re-execute) and the stale partial __next_f state corrupts
            // the new flight payload (verified live). The frame gets a
            // brand-new realm — fresh module map, fresh flight queue, its
            // own watchdog instance — while its DOCUMENT comes from the
            // complete fetched copy, not a network navigation, so the
            // document-stream stall cannot recur. Relative URLs resolve
            // against this page (about:blank inherits the base URL);
            // storage and cookies are shared (same origin).
            var f = document.createElement("iframe");
            f.setAttribute("title", "NOMOFEE");
            f.setAttribute("aria-hidden", "true");
            f.style.cssText =
              "position:fixed;inset:0;width:100vw;height:100vh;border:0;z-index:2147483646;background:#fff";
            (document.body || document.documentElement).appendChild(f);
            var fdoc = f.contentDocument;
            if (!fdoc) throw new Error("recovery frame unavailable");
            fdoc.open();
            fdoc.write(html);
            fdoc.close();
            window.__smRecoveredViaFrame = true;
            note("write-recovery delivered — complete document mounted in fresh realm (" + html.length + " chars)");
            removeBanner();
          } catch (e6) {
            window.__smWriting = false;
            note("write-recovery frame threw — falling back to reload");
            done(false);
            return;
          }
          done(true);
        })
        .catch(function () {
          if (settled) return;
          settled = true;
          window.clearTimeout(to);
          window.__smWriting = false;
          bumpWrCap();
          note("write-recovery failed (fetch) — falling back to reload");
          done(false);
        });
    } catch (e) {
      try {
        window.__smWriting = false;
      } catch (e2) {}
      done(false);
    }
  };
  // G6.7b: stall→healthy transition state. sawStall is set by ANY delivery
  // stall classification and consumed by exactly ONE recovery reload (which
  // also resets the _smhr budget); recoveries caps those reloads at 3 so a
  // flapping proxy can never loop the page.
  var sawStall = false;
  var recoveries = 0;
  // G6.9: terminal self-heal bookkeeping. healthyStreak counts consecutive
  // all-healthy probe cycles that reached the terminal branch (that branch is
  // only reachable through the all-healthy chain, so being there at all means
  // every probe just passed); lastHealAt rate-limits clean reloads to one per
  // 10 minutes so a still-sick edge cannot loop the page.
  var healthyStreak = 0;
  var lastHealAt = 0;
  function attemptRecovery() {
    try {
      if (window.__smHydrated) {
        removeBanner();
        resetWrCap();
        return;
      }
      if (window.__smRecoveredViaFrame) return; // G6.8: the recovery frame owns the app
      if (window.__smWriting) return; // a newer instance owns the tab
      var attempt = retryCount();
      // G6.9: stale-episode reset — a URL whose _smt timestamp predates this
      // load by >10 min belongs to a DEAD episode (user returned to a stuck
      // tab, or F5'd a URL the watchdog poisoned during an outage that has
      // since ended). Strip the markers and reset every budget so this load
      // behaves like the first of a fresh episode instead of insta-terminal.
      if (attempt > 0 && episodeStale()) {
        try {
          window.sessionStorage.setItem("_smwrc", "0");
        } catch (e4) {}
        try {
          var su = new URL(window.location.href);
          su.searchParams.delete("_smhr");
          su.searchParams.delete("_smt");
          window.history.replaceState(null, "", su.href);
        } catch (e5) {}
        attempt = 0;
        note("stale episode detected — budgets reset (fresh episode)");
      }
      probeApi(PROBE_PATH, function (apiOk) {
        try {
          if (window.__smHydrated) {
            removeBanner();
            return;
          }
          if (!apiOk) {
            healthyStreak = 0;
            note("path dead — reload provably useless; banner up, probing until it recovers");
            setBannerText(
              "The app did not finish loading. Waiting for the connection to recover — it will reload automatically."
            );
            ensureBanner();
            return;
          }
          probeStatic(STATIC_PROBE_PATH, function (staticOk) {
            try {
              if (window.__smHydrated) {
                removeBanner();
                return;
              }
              if (!staticOk) {
                healthyStreak = 0;
                note("delivery stall — static delivery dead; budget preserved, reactive recovery armed");
                setBannerText(
                  "The preview connection is stalling file delivery — your data is safe. Auto-recovery is active; opening the preview in a new tab fixes it instantly."
                );
                ensureBanner();
                sawStall = true;
                return;
              }
              probeChunk(CHUNK_PROBE_PATH, function (chunkOk) {
                try {
                  if (window.__smHydrated) {
                    removeBanner();
                    return;
                  }
                  if (!chunkOk) {
                    healthyStreak = 0;
                    note("delivery stall — 1MB chunk-class probe dead (real chunks stalled too); budget preserved, reactive recovery armed");
                    setBannerText(
                      "The preview connection is stalling file delivery — your data is safe. Auto-recovery is active; opening the preview in a new tab fixes it instantly."
                    );
                    ensureBanner();
                    sawStall = true;
                    return;
                  }
                  // All delivery paths healthy — G6.8: WRITE-RECOVERY first
                  // (complete-document rewrite; no navigation, no stream to
                  // stall). The G6.7b transition / budgeted reload chain is
                  // the fallback when write-recovery is capped or fails.
                  note("stuck load, paths healthy — attempting write-recovery");
                  window.__smRecover(function (ok) {
                    try {
                      if (window.__smHydrated) return;
                      if (ok) return; // the written document's watchdog owns the tab
                      if (sawStall && recoveries < 3) {
                        var rnow = Date.now();
                        if (rnow - Math.max(lastNavAt, lastReloadAt) < MIN_RELOAD_GAP_MS) return; // too soon — retry next cycle
                        sawStall = false;
                        recoveries++;
                        note("stall cleared — recovery reload (budget reset, recovery " + recoveries + "/3)");
                        lastReloadAt = rnow;
                        reloadOnce(1); // fresh budget for the new episode
                        return;
                      }
                      sawStall = false;
                      if (attempt >= MAX_TOTAL_RELOADS) {
                        // G6.9: terminal no longer means forever. This branch is
                        // only reachable through the all-healthy probe chain,
                        // so reaching it at all means the edge episode that
                        // burned the budget may be OVER. After 3 consecutive
                        // all-healthy cycles (~15 s), fire ONE clean reload
                        // (markers stripped = full budget); rate-limited to one
                        // per 10 minutes so a still-sick edge cannot loop.
                        healthyStreak++;
                        note("terminal — reload budget exhausted; watching for recovery (streak " + healthyStreak + "/3)");
                        setBannerText(
                          "The app could not finish loading. Tap Reload below — your session is kept — or open the preview in a new tab."
                        );
                        ensureBanner();
                        if (
                          healthyStreak >= 3 &&
                          Date.now() - lastHealAt > STALE_EPISODE_MS
                        ) {
                          lastHealAt = Date.now();
                          healthyStreak = 0;
                          note("terminal self-heal — clean reload with fresh budget");
                          cleanReload();
                        }
                        return;
                      }
                      note("stuck load, write-recovery unavailable — reloading (attempt " + (attempt + 1) + ", backoff " + backoffGapFor(attempt + 1) + "ms)");
                      var now = Date.now();
                      if (now - Math.max(lastNavAt, lastReloadAt) < backoffGapFor(attempt + 1)) return;
                      setBannerText("The app did not finish loading. Retrying automatically — one moment.");
                      ensureBanner();
                      if (attempt + 1 === MAX_AUTO_RELOADS) nukeClientState();
                      lastReloadAt = Date.now();
                      reloadOnce(attempt + 1);
                    } catch (e3) {}
                  });
                } catch (e2) {}
              });
            } catch (e2) {}
          });
        } catch (e2) {}
      });
    } catch (e) {}
  }
  function check(extended) {
    try {
      if (window.__smHydrated) {
        removeBanner();
        resetWrCap();
        return;
      }
      if (window.__smRecoveredViaFrame) return; // G6.8: recovery frame owns the app
      if (!extended && document.readyState === "loading") {
        window.setTimeout(function () { check(true); }, 12000);
        return;
      }
      attemptRecovery();
      window.__smWatchdogTimer = window.setInterval(function () {
        try {
          if (window.__smHydrated) {
            removeBanner();
            resetWrCap();
            return;
          }
          attemptRecovery();
        } catch (e) {}
      }, PROBE_EVERY_MS);
    } catch (e) {}
  }
  window.setTimeout(function () { check(false); }, 20000);
})();`;

// G1.1 (GROUNDWORK-ROADMAP.md — PWA baseline): the viewportExport every
// notched-device surface needs. viewportFit:"cover" extends the web viewport
// INTO the notch/home-indicator areas — the app already paints safe-area
// padding in 6 components (env(safe-area-inset-*)); without cover those
// insets are 0 and the padding silently no-ops. Pinch-zoom stays ENABLED
// (no maximumScale — accessibility). interactiveWidget is pinned to
// "resizes-visual" so the on-screen keyboard resizes the visual viewport
// consistently across browsers instead of per-engine defaults. themeColor
// follows the light/dark tokens from globals.css.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  interactiveWidget: "resizes-visual",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#fafeff" },
    { media: "(prefers-color-scheme: dark)", color: "#0b2229" },
  ],
};

export const metadata: Metadata = {
  title: "NOMOFEE — Multi-vendor Marketplace",
  description:
    "NOMOFEE is a multi-vendor marketplace: discover independent storefronts, shop curated goods, and manage your own store. Built with Next.js, TypeScript, Tailwind CSS and shadcn/ui.",
  keywords: ["NOMOFEE", "marketplace", "multi-vendor", "ecommerce", "Next.js", "storefront"],
  authors: [{ name: "NOMOFEE" }],
  // G1.2 — PWA installability: manifest + raster icons (generated from
  // public/logo.svg by scripts/generate-pwa-icons.ts).
  manifest: "/manifest.webmanifest",
  icons: {
    icon: [
      { url: "/logo.svg", type: "image/svg+xml" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: "/icons/apple-touch-icon.png",
  },
  // iOS Safari (no WebApp manifest install prompt): marks the page capable
  // of running standalone once added to the home screen; the in-app hint
  // (G1.5) walks the user through Share → Add to Home Screen.
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "NOMOFEE",
  },
  openGraph: {
    title: "NOMOFEE — Multi-vendor Marketplace",
    description: "Discover independent storefronts and shop curated goods.",
    siteName: "NOMOFEE",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "NOMOFEE — Multi-vendor Marketplace",
    description: "Discover independent storefronts and shop curated goods.",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body
        className={`${jakartaSans.variable} ${geistMono.variable} ${rajdhani.variable} ${orbitron.variable} antialiased bg-background text-foreground`}
      >
        {/* G6.4b: inline (pre-React) hydration watchdog — must execute even
            when React never hydrates; see the module docblock above. */}
        <script dangerouslySetInnerHTML={{ __html: HYDRATION_WATCHDOG_SCRIPT }} />
        {children}
        <Toaster />
      </body>
    </html>
  );
}
