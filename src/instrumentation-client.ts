// ============================================================================
// src/instrumentation-client.ts — PHASE 2 (master preview-stability task):
// explicit client startup MILESTONES + lightweight browser failure capture.
// ----------------------------------------------------------------------------
// Next.js loads this module when the CLIENT JavaScript runtime boots — before
// any application component executes. That makes its module body the earliest
// reliable "client JS started" evidence point (milestone 2 of 3).
//
// Milestones (all recorded on window.__APP_MILESTONES, timestamps in ms
// relative to performance.timeOrigin — comparable with DevTools timings):
//   1. htmlParsed        — DOMContentLoaded (added here if not already set;
//                           captured earlier via the early listener below).
//   2. clientStart       — this module executing (JS chunk delivery completed
//                           AND the module graph began evaluating).
//   3. hydrated          — React hydration completed; set by AppRoot's boot
//                           effect (src/components/app-root.tsx) together with
//                           window.__APP_HYDRATED__ = true.
//
// Failure capture (window.__APP_DIAG, bounded ring buffer — max 120 entries):
//   • window "error" events (script load failures, uncaught exceptions)
//   • "unhandledrejection"
//   • "securitypolicyviolation" (CSP violations — resource/URL + directive)
//
// Resource timing (window.__APP_RESOURCES, bounded — max 240 entries):
//   • PerformanceObserver "resource" entries for script/fetch/link initiators
//     on /_next/ (chunks, module preloads) and /api/ (RSC + data requests),
//     each recorded once it COMPLETES with url/duration/transferSize/
//     encodedBodySize/decodedBodySize. NOTE (per the task's explicit caution):
//     Resource Timing only reports COMPLETED transfers — it cannot observe
//     the live progress or the hang of an in-flight request; pending-request
//     forensics remain the inline watchdog's job (layout.tsx).
//
// Everything is best-effort: guarded, no dependencies, no network calls, no
// user-visible output. This module MUST never throw — wrap all top-level work.
declare global {
  interface Window {
    __APP_MILESTONES?: { htmlParsed?: number; clientStart: number; hydrated?: number };
    __APP_DIAG?: unknown[];
    __APP_RESOURCES?: unknown[];
  }
}

(function recordMilestonesAndDiagnostics() {
  try {
    const t0 = (performance.timeOrigin || Date.now()) as number;
    const rel = () => Math.round(performance.now() + (performance.timeOrigin ? 0 : Date.now() - t0));

    // ---- Milestone 2: client instrumentation started -------------------------
    if (!window.__APP_MILESTONES) {
      window.__APP_MILESTONES = { clientStart: rel() };
    }
    const milestones = window.__APP_MILESTONES;
    milestones.clientStart = rel();

    // ---- Milestone 1: HTML parsed (DOMContentLoaded) ------------------------
    if (document.readyState === "loading") {
      document.addEventListener(
        "DOMContentLoaded",
        () => {
          try {
            milestones.htmlParsed = rel();
          } catch {
            /* best-effort only */
          }
        },
        { once: true },
      );
    } else {
      milestones.htmlParsed = rel(); // already parsed before this module ran
    }

    // ---- Bounded diagnostic ring buffer --------------------------------------
    if (!window.__APP_DIAG) window.__APP_DIAG = [];
    const diag = window.__APP_DIAG;
    const pushDiag = (entry: unknown) => {
      try {
        diag.push(entry);
        if (diag.length > 120) diag.splice(0, diag.length - 120);
      } catch {
        /* best-effort only */
      }
    };

    window.addEventListener("error", (ev) => {
      pushDiag({
        t: rel(),
        kind: "error",
        message: String((ev.error && (ev.error as Error).message) || ev.message || ""),
        source: ev.filename || "",
        lineno: ev.lineno || 0,
      });
    });

    window.addEventListener("unhandledrejection", (ev) => {
      pushDiag({
        t: rel(),
        kind: "unhandledrejection",
        message: String((ev.reason && (ev.reason as Error).message) || ev.reason || ""),
      });
    });

    document.addEventListener("securitypolicyviolation", (ev) => {
      pushDiag({
        t: rel(),
        kind: "csp-violation",
        directive: ev.violatedDirective,
        blockedUri: ev.blockedURI,
        source: ev.sourceFile || "",
      });
    });

    // ---- Completed-resource timing (JS chunks / preloads / API calls) -------
    if (!window.__APP_RESOURCES) window.__APP_RESOURCES = [];
    const resources = window.__APP_RESOURCES;
    try {
      const relevant = (url: string, initiator: string) =>
        (initiator === "script" || initiator === "link" || initiator === "fetch" || initiator === "xmlhttprequest") &&
        (url.includes("/_next/") || url.includes("/api/"));
      const po = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          try {
            const r = e as PerformanceResourceTiming;
            if (!relevant(r.name, r.initiatorType)) continue;
            resources.push({
              t: rel(),
              url: r.name,
              initiator: r.initiatorType,
              duration: Math.round(r.duration),
              transferSize: r.transferSize,
              encodedBodySize: r.encodedBodySize,
              decodedBodySize: r.decodedBodySize,
            });
            if (resources.length > 240) resources.splice(0, resources.length - 240);
          } catch {
            /* entry-level best-effort */
          }
        }
      });
      po.observe({ type: "resource", buffered: true });
    } catch {
      /* PerformanceObserver unavailable — milestones + error capture stand */
    }
  } catch {
    /* never let diagnostics break app boot */
  }
})();

export {};
