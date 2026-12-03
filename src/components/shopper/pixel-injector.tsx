"use client";
// ============================================================================
// AD-RETARGETING — browser pixel injector (workplan T-P2-PIX-1, with TikTok
// T-P3-PIX-1 and GA4 T-P4-PIX-1 sharing this loader).
//
// Architecture (docs/ad-retargeting/07 §1.2): the browser fires ONLY the
// pixel base code + PageView — every CONTENT event is delivered exactly once
// by the SERVER pipeline with a stable event_id (the AnalyticsEvent dedupKey;
// platform namespace "nfp:"), so platform-side browser/server dedup is
// guaranteed by construction. No client content-event firing exists.
//
// Dual pixel (doc 02): the VENDOR's pixels and the NOMOFEE platform pixels
// inject side by side on every storefront/PDP surface.
//
// Consent gate (open item O7 — full banner NOT built): pixels fire only when
// the nf_ad_consent=1 cookie exists. Until consent, injection is deferred and
// re-checked (interval + custom event); a future banner can call
// window.__nfAdConsentGranted() or set the cookie and dispatch
// "nf-ad-consent-granted".
// ============================================================================

import { useEffect } from "react";

type PixelsConfig = {
  vendor: { provider: "meta" | "tiktok" | "google"; pixelId: string }[];
  platform: { meta: string | null; tiktok: string | null; ga4: string | null };
};

type InjectorGlobal = typeof globalThis & {
  __nfPixelsInjected?: string[];
  __nfAdConsentGranted?: () => void;
};

const CONSENT_COOKIE = "nf_ad_consent";
const CONSENT_EVENT = "nf-ad-consent-granted";

function readConsentCookie(): boolean {
  try {
    return document.cookie
      .split(";")
      .map((c) => c.trim())
      .some((c) => c === `${CONSENT_COOKIE}=1`);
  } catch {
    return false;
  }
}

function injectMeta(pixelId: string): void {
  const w = window as unknown as Record<string, unknown>;
  type Fbq = ((...args: unknown[]) => void) & { queue?: unknown[]; loaded?: boolean; version?: string };
  if (w.fbq) return;
  // Meta's snippet contract: a global fbq stub queues calls until fbevents.js
  // takes over. Minimal faithful implementation.
  const queue: unknown[] = [];
  const stub: Fbq = (...args: unknown[]) => {
    queue.push(args);
  };
  stub.queue = queue;
  stub.loaded = true;
  stub.version = "2.0";
  w.fbq = stub;
  if (!w._fbq) w._fbq = stub;
  const script = document.createElement("script");
  script.async = true;
  script.src = "https://connect.facebook.net/en_US/fbevents.js";
  document.head.appendChild(script);
  stub("init", pixelId);
  stub("track", "PageView");
}

function injectTiktok(pixelId: string): void {
  const w = window as unknown as Record<string, unknown>;
  if (w.ttq) return;
  type Ttq = { track: (name: string, data?: unknown) => void; page: () => void; load: (id: string) => void };
  const ttq: Ttq = {
    load(id: string) {
      const script = document.createElement("script");
      script.async = true;
      script.src = `https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=${encodeURIComponent(id)}&lib=ttq`;
      document.head.appendChild(script);
    },
    track() {},
    page() {},
  };
  w.ttq = ttq;
  ttq.load(pixelId);
  ttq.page();
}

function injectGa4(measurementId: string): void {
  const w = window as unknown as Record<string, unknown>;
  if (w.gtag) return;
  const dataLayer = (w.dataLayer as unknown[] | undefined) ?? [];
  w.dataLayer = dataLayer;
  const gtag = (...args: unknown[]) => {
    dataLayer.push(args);
  };
  w.gtag = gtag;
  gtag("js", new Date());
  gtag("config", measurementId); // send_page_view defaults to true — PageView fires here.
  const script = document.createElement("script");
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
  document.head.appendChild(script);
}

function injectAll(config: PixelsConfig): void {
  const g = globalThis as InjectorGlobal;
  g.__nfPixelsInjected ??= [];
  const seen = new Set(g.__nfPixelsInjected);

  const mark = (key: string, inject: () => void) => {
    if (seen.has(key)) return;
    seen.add(key);
    g.__nfPixelsInjected!.push(key);
    try {
      inject();
    } catch {
      // A dead ad CDN must never break the storefront.
    }
  };

  for (const v of config.vendor) {
    if (v.provider === "meta") mark(`meta:${v.pixelId}`, () => injectMeta(v.pixelId));
    if (v.provider === "tiktok") mark(`tiktok:${v.pixelId}`, () => injectTiktok(v.pixelId));
    if (v.provider === "google") mark(`ga4:${v.pixelId}`, () => injectGa4(v.pixelId));
  }
  if (config.platform.meta) mark("meta:platform", () => injectMeta(config.platform.meta!));
  if (config.platform.tiktok) mark("tiktok:platform", () => injectTiktok(config.platform.tiktok!));
  if (config.platform.ga4) mark("ga4:platform", () => injectGa4(config.platform.ga4!));
}

/**
 * Mount on storefront/PDP surfaces. `storeSlug` scopes the vendor pixels;
 * omit it (market-wide surfaces) to inject the platform pixels only.
 * Renders nothing — side effects only.
 */
export default function PixelInjector({ storeSlug }: { storeSlug?: string }) {
  useEffect(() => {
    let cancelled = false;
    let poller: ReturnType<typeof setInterval> | null = null;
    const g = globalThis as InjectorGlobal;

    const load = async () => {
      try {
        const qs = storeSlug ? `?store=${encodeURIComponent(storeSlug)}` : "";
        const res = await fetch(`/api/sf/pixels${qs}`, { cache: "no-store" });
        if (!res.ok) return;
        const body = (await res.json()) as { data?: PixelsConfig };
        if (cancelled || !body.data) return;
        injectAll(body.data);
      } catch {
        // Advisory only — never break the surface.
      }
    };

    const waitForConsent = () => {
      if (readConsentCookie()) {
        void load();
        return;
      }
      poller = setInterval(() => {
        if (cancelled) return;
        if (readConsentCookie()) {
          if (poller) clearInterval(poller);
          poller = null;
          void load();
        }
      }, 2000);
    };

    const onConsent = () => {
      if (poller) {
        clearInterval(poller);
        poller = null;
      }
      void load();
    };
    window.addEventListener(CONSENT_EVENT, onConsent);
    g.__nfAdConsentGranted = onConsent;

    waitForConsent();
    return () => {
      cancelled = true;
      if (poller) clearInterval(poller);
      window.removeEventListener(CONSENT_EVENT, onConsent);
    };
  }, [storeSlug]);

  return null;
}
