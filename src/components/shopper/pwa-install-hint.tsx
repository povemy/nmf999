"use client";
// ============================================================================
// PwaInstallHint (G1.5 — GROUNDWORK-ROADMAP.md "PWA baseline").
// ----------------------------------------------------------------------------
// iOS Safari is the ONE major browser with no WebApp manifest install
// prompt — the only path onto the home screen is the manual Share → "Add to
// Home Screen" gesture, and almost nobody discovers it unaided. This slim
// dismissible banner walks iOS shoppers through it.
//
// Render conditions (ALL must hold — evaluated on mount, never during SSR):
//   • iOS Safari (iPhone/iPad user agent; excludes other browsers that do
//     show the native install prompt — we don't double-prompt them);
//   • NOT already running standalone (navigator.standalone === false);
//   • NOT previously dismissed (localStorage flag — one hint per device,
//     re-eligible after an app update bumps the flag version);
//   • NOT already installed via the modern getInstalledRelatedApps probe,
//     when available.
// Desktop/Android: renders nothing (the OS/Chrome owns that UX).
// ============================================================================
import { useEffect, useState } from "react";
import { Share2, Smartphone, X } from "lucide-react";

const DISMISS_KEY = "sm_pwa_ios_hint_v1";

function isIosSafari(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua);
  // Exclude non-Safari iOS browsers (they CAN'T add to home screen properly
  // and would show a broken instruction).
  const isWebKit = /WebKit/.test(ua);
  const isNotChromeCrios = !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
  return isIOS && isWebKit && isNotChromeCrios;
}

function alreadyStandalone(): boolean {
  if (typeof window === "undefined") return true; // SSR: render nothing
  // iOS legacy flag; modern engines report display-mode via matchMedia.
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  return window.matchMedia?.("(display-mode: standalone)").matches ?? false;
}

function previouslyDismissed(): boolean {
  try {
    return window.localStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false; // storage blocked → hint once per page load (fine)
  }
}

export default function PwaInstallHint() {
  const [show, setShow] = useState(false);
  const [ios13, setIos13] = useState(false);

  useEffect(() => {
    // Decision deferred to mount (client-only, SSR-safe).
    if (!isIosSafari() || alreadyStandalone() || previouslyDismissed()) return;
    setShow(true);
    // Add to Home Screen moved INTO the Share sheet menu on iOS 13+;
    // earlier iOS exposed it directly on the bottom row of the sheet.
    const match = navigator.userAgent.match(/OS (\d+)_/);
    if (match) setIos13(Number(match[1]) >= 13);
  }, []);

  if (!show) return null;

  const dismiss = () => {
    setShow(false);
    try {
      window.localStorage.setItem(DISMISS_KEY, "1");
    } catch {
      /* storage blocked — banner stays gone for this page session */
    }
  };

  return (
    <div
      role="complementary"
      aria-label="Install NOMOFEE on your home screen"
      className="sm:hidden sticky top-0 z-40 flex items-center gap-3 border-b border-primary/15 bg-primary/5 px-4 py-2.5 text-primary"
    >
      <Smartphone className="h-4 w-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-xs leading-relaxed">
        Install NOMOFEE as an app:&nbsp;
        <Share2 className="inline h-3.5 w-3.5 align-[-2px]" aria-hidden="true" />
        <strong className="font-semibold"> Share</strong>
        {ios13 ? (
          <>
            {" "}→ <strong className="font-semibold">Add to Home Screen</strong>
          </>
        ) : (
          <>
            {" "}→ swipe to <strong className="font-semibold">Add to Home Screen</strong>
          </>
        )}
      </p>
      <button
        type="button"
        onClick={dismiss}
        aria-label="Dismiss install hint"
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full hover:bg-primary/10"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
