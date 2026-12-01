// ============================================================================
// back-event.ts (G5.3 — GROUNDWORK-ROADMAP.md "Global hardware-back handler")
// ----------------------------------------------------------------------------
// The ZERO-Capacitor half of the hardware-back bridge. This module is safe to
// import from ANY component (static, bundled in both web and native builds):
// it depends on nothing but the DOM, so it can never pull @capacitor/* into
// the web bundle.
//
// THE GENERALIZED PATTERN (extends the C2.x pushState dialog convention):
//   • Components that can consume a Back press register a listener for
//     NATIVE_BACK_EVENT and call preventDefault() when they handled it.
//   • The native glue (src/lib/native/shell.ts) fires the event on every
//     Android hardware Back press; preventDefault means "consumed".
//   • History-entry sentinels need NO listener here: ANY history entry whose
//     state object carries a key with the "nomofee" prefix (nomofeeAuthModal,
//     nomofeeCheckoutPhase, … future adopters of the convention) is popped
//     by the glue itself via window.history.back() — the existing popstate
//     handlers then do their thing (close the dialog / step the checkout
//     phase). This is what generalizes the pattern beyond the two original
//     call-sites with zero per-component code.
// ============================================================================

/** Custom DOM event carrying the hardware-back intent (native builds only —
 *  the web never dispatches it, so web-mode listeners are inert by default). */
export const NATIVE_BACK_EVENT = "nomofee-native-back";

/** Fire the hardware-back intent through the app's component tree.
 *  Returns true when a component consumed it (preventDefault) — the native
 *  glue then does NOTHING further (no webview history pop, no exit prompt). */
export function requestNativeBack(): boolean {
  if (typeof window === "undefined") return false;
  const ev = new CustomEvent(NATIVE_BACK_EVENT, { cancelable: true });
  window.dispatchEvent(ev);
  return ev.defaultPrevented;
}

/** True when a history-entry state object carries the "nomofee" sentinel key
 *  convention (any key starting with "nomofee" — nomofeeAuthModal,
 *  nomofeeCheckoutPhase, and any future dialog that adopts the C2.x pattern).
 *  The glue uses this to decide whether a plain window.history.back() would
 *  be consumed by the app's own popstate handlers. */
export function hasNomofeeHistoryMarker(state: unknown): boolean {
  return (
    typeof state === "object" &&
    state !== null &&
    Object.keys(state as Record<string, unknown>).some((k) => k.startsWith("nomofee"))
  );
}
