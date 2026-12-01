"use client";
// NOMOFEE single-route app shell — portal switcher across the three surfaces:
// Shopper (marketplace + storefronts), Seller (dashboard), Admin (command centre).
// In production these live on separate hosts (market/nomofee.io, seller.nomofee.io,
// admin.nomofee.io); in this sandbox they are surfaces on one route.
import { Component, useEffect, useRef, type ErrorInfo, type ReactNode } from "react";
import dynamic from "next/dynamic";
import { useApp } from "@/lib/app-store";
import ShopperShell from "@/components/shopper/shopper-shell";
import PortalFab from "@/components/portal-fab";
import { Toaster } from "@/components/ui/sonner";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SESSION_EXPIRED_EVENT, isSessionStorageEvent } from "@/lib/session-events";
import { registerServiceWorker } from "@/lib/pwa";
import { isNativeVariant } from "@/lib/config/runtime-config";
import { initNativeShell, notifyNativeShellReady } from "@/lib/native/shell";

declare global {
  interface Window {
    /** G6.4 hydration-watchdog flag — set by AppRoot's boot effect (the first
     *  code that runs once React hydrated). The inline watchdog script in
     *  layout.tsx reloads the document once if it is still missing ~20 s in
     *  (the silent "header/footer only" stalled-shell state). */
    __smHydrated?: boolean;
    /** PHASE-2 (master preview-stability task) — milestone 3 marker. Set in
     *  the SAME boot effect as __smHydrated; instrumentation-client.ts keeps
     *  the timestamp side (window.__APP_MILESTONES.hydrated). Indicates the
     *  hydration milestone ONLY — not that every component/API succeeded. */
    __APP_HYDRATED__?: boolean;
  }
}

// Phase 2.4 (C2.x) — portal code-splitting: the Seller Centre and Admin
// Console bundles are only ever needed by authenticated seller/admin users,
// so they are next/dynamic chunks instead of static imports. Shopper sessions
// (the default surface) never download them. Loading fallback mirrors the
// `me.loaded` boot loader so the async chunk fetch reads as the same spinner.
// Rationale + measured-expectation notes: docs/phase24/portal-code-splitting.md
function PortalChunkLoading() {
  return (
    <div className="flex-1 flex items-center justify-center" role="status" aria-label="Loading portal">
      <div className="flex flex-col items-center gap-3 text-muted-foreground">
        <Loader2 className="h-8 w-8 animate-spin" />
        <p className="text-sm">Loading…</p>
      </div>
    </div>
  );
}

// G6.4a-c (preview-sandbox self-heal) — TRANSIENT DYNAMIC-CHUNK RETRY.
// ----------------------------------------------------------------------------
// next/dynamic caches the loader's promise ONCE: if the chunk fetch fails
// transiently (dev server mid-recompile, proxy hiccup, mobile-network blip),
// the rejected promise is cached forever and the surface shows its
// "Loading…" spinner indefinitely — header/footer fine, middle stuck. That
// is the post-hydration twin of the pre-hydration stall the inline watchdog
// (layout.tsx G6.4a) heals, and it produces the SAME operator symptom.
// Retrying INSIDE the loader promise keeps next/dynamic's cache valid while
// absorbing the transient window (3 attempts, 1.5 s → 3 s → 6 s backoff);
// after that the rejection surfaces and the SurfaceRecoveryBoundary below
// offers a manual Reload instead of a forever-spinner.
function importWithRetry<T>(load: () => Promise<T>, retriesLeft = 3, delayMs = 1500): Promise<T> {
  return load().catch((err) => {
    if (retriesLeft <= 0) throw err;
    return new Promise<T>((resolve) => setTimeout(resolve, delayMs)).then(() =>
      importWithRetry(load, retriesLeft - 1, Math.min(delayMs * 2, 6000)),
    );
  });
}
const SellerShell = dynamic(() => importWithRetry(() => import("@/components/seller/seller-shell")), {
  ssr: false,
  loading: PortalChunkLoading,
});
const AdminShell = dynamic(() => importWithRetry(() => import("@/components/admin/admin-shell")), {
  ssr: false,
  loading: PortalChunkLoading,
});

// G6.4a-c: last-resort render-recovery. Without a boundary, a failed chunk
// import (or any surface render error) unmounts the whole tree — a full
// white screen. This boundary catches it and offers a Reload that restarts
// the page cleanly (session/auth live in httpOnly cookies + storage, so
// nothing is lost). Scoped to the surface switch so the demo chrome
// (PortalFab) and global Toaster survive.
class SurfaceRecoveryBoundary extends Component<{ children: ReactNode }, { hasError: boolean }> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[NOMOFEE] Surface render failed — recovery panel shown.", error, info.componentStack);
  }
  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div className="flex-1 flex items-center justify-center p-6">
        <div
          className="w-full max-w-sm rounded-xl border bg-card text-card-foreground p-6 text-center shadow-sm"
          role="alert"
        >
          <RefreshCw className="h-8 w-8 mx-auto text-muted-foreground" aria-hidden="true" />
          <p className="mt-3 font-medium">Something interrupted the app.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            A resource failed to load. Reloading restores everything — your session is kept.
          </p>
          <Button className="mt-4 w-full" onClick={() => window.location.reload()}>
            Reload app
          </Button>
        </div>
      </div>
    );
  }
}

export default function AppRoot() {
  const surface = useApp((s) => s.surface);
  const refreshMe = useApp((s) => s.refreshMe);
  const hydrateSurface = useApp((s) => s.hydrateSurface);
  const me = useApp((s) => s.me);

  useEffect(() => {
    // G6.4 (preview-sandbox self-heal): React has HYDRATED — the inline
    // watchdog script in layout.tsx is watching for exactly this moment.
    // Flag first (never gated on anything below), then clear the auto-retry
    // marker from the URL so a LATER fresh stall still has its one auto-reload
    // available (and landing links like ?sf= keep their params untouched).
    window.__smHydrated = true;
    // PHASE-2 milestone 3: canonical hydration-complete marker (alias —
    // same instant as __smHydrated; see instrumentation-client.ts).
    try {
      window.__APP_HYDRATED__ = true;
      if (window.__APP_MILESTONES) window.__APP_MILESTONES.hydrated = Math.round(performance.now());
    } catch {
      /* best-effort diagnostics only */
    }
    try {
      const u = new URL(window.location.href);
      // _smhr: the G6.4 watchdog auto-retry counter; _smt: its cache-buster
      // (G6.4c probe-gated reloads append it). Both are watchdog-internal.
      if (u.searchParams.has("_smhr") || u.searchParams.has("_smt")) {
        u.searchParams.delete("_smhr");
        u.searchParams.delete("_smt");
        window.history.replaceState(null, "", u.href);
      }
    } catch {
      /* URL/history unavailable in this context — best-effort only */
    }
    hydrateSurface();
    refreshMe();
    // G1.3 (PWA baseline): register the service worker once per load —
    // dev profile caches nothing (HMR-safe), production profile precaches
    // the app shell. Silent-failure by design (progressive enhancement).
    registerServiceWorker();
    // G5 (Capacitor native shell): hardware Back, status bar, splash glue.
    // No-op in the web variant (dynamic plugin imports never even load).
    void initNativeShell();
  }, [hydrateSurface, refreshMe]);

  // G5.4: hide the native splash once the app shell is showing real content.
  // The shopper surface renders IMMEDIATELY now (public, guest-safe — see the
  // render tree below), so for it the trigger is the shell mount itself; the
  // auth-gated seller/admin portals still key on me.loaded. One-shot via ref:
  // whichever fires first wins. The capacitor.config.ts launchShowDuration is
  // the never-stuck fallback; web variant = no-op.
  const shellReadyRef = useRef(false);
  useEffect(() => {
    if (shellReadyRef.current) return;
    if (surface === "shopper" || me.loaded) {
      shellReadyRef.current = true;
      void notifyNativeShellReady();
    }
  }, [surface, me.loaded]);

  // ---- session liveness watchers (sign-out reliability fix) ----------------
  // A session can die underneath a mounted portal: another tab signs out, an
  // admin suspends/terminates the account (revokes every token), or the 7-day
  // TTL lapses. Without these listeners the portal kept rendering a fully
  // interactive dashboard whose every action 401'd — the "sign out must be
  // just a decoration" effect. Every signal converges on ONE cheap re-check
  // of /api/auth/me; when it reports signed-out the shell auth gates below
  // take over immediately (seller/admin surfaces drop to their login screens).
  useEffect(() => {
    let lastCheck = 0;
    const CHECK_FLOOR_MS = 2500; // debounce bursts (a dead session 401s many endpoints at once)
    const recheck = () => {
      const now = Date.now();
      if (now - lastCheck < CHECK_FLOOR_MS) return;
      lastCheck = now;
      void refreshMe();
    };
    const onStorage = (e: StorageEvent) => {
      if (isSessionStorageEvent(e)) recheck();
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") recheck();
    };
    window.addEventListener("storage", onStorage); // cross-tab sign-in / sign-out
    window.addEventListener(SESSION_EXPIRED_EVENT, recheck); // 401 from any API helper
    window.addEventListener("focus", recheck); // returning to a long-idle tab
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SESSION_EXPIRED_EVENT, recheck);
      window.removeEventListener("focus", recheck);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refreshMe]);

  return (
    <div className="min-h-screen flex flex-col bg-background">
      {/* portal switcher (demo chrome) — single draggable floating button.
          G5: the native app is the SHOPPER experience — hide the web-demo
          portal switcher (seller/admin stay web-only). */}
      {!isNativeVariant && <PortalFab />}

      {/* Global toast container — mounted ABOVE the surface switch so
          notifications survive portal changes (the "Signed out" toast used to
          vanish with the seller shell unmounting, and admin had no sonner
          container at all). */}
      <Toaster position="bottom-right" richColors closeButton />

      {/* Boot gate — the SHOPPER surface renders immediately, ungated: the
          marketplace is the public default surface and ShopperShell is
          hydration-safe with `me` unresolved (its account chip paints a
          neutral same-size placeholder; the market grid runs its own
          skeletons — guest browsing is a first-class state). Gating it on the
          /api/auth/me round-trip serialized the whole boot: spinner → auth →
          only THEN start fetching market content. Now auth + market run in
          PARALLEL behind per-region skeletons.
          Seller/admin portals stay gated on me.loaded (authenticated-only
          surfaces behind dynamic chunks) — the spinner remains for them. */}
      {/* G6.4a-c: render-recovery boundary around the surface switch — a
          failed chunk import or surface render error must degrade to a
          reload card, never a white screen. */}
      <SurfaceRecoveryBoundary>
        {surface === "shopper" ? (
          <ShopperShell />
        ) : !me.loaded ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="flex flex-col items-center gap-3 text-muted-foreground">
              <Loader2 className="h-8 w-8 animate-spin" />
              <p className="text-sm">Loading NOMOFEE…</p>
            </div>
          </div>
        ) : surface === "seller" ? (
          <SellerShell />
        ) : (
          <AdminShell />
        )}
      </SurfaceRecoveryBoundary>
    </div>
  );
}
