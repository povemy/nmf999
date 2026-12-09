// ============================================================================
// CHECKOUT PAYMENT METHODS — single source of truth (F-14 remediation).
// ----------------------------------------------------------------------------
// Before this module the buyer-facing method list lived in TWO places that
// had already drifted apart: the server validated against
// KNOWN_PROVIDERS in app/api/checkout/create/route.ts (5 ids, incl.
// fpx_curlec) while the shopper checkout UI hardcoded 4 — a buyer could
// never select a method the server would have accepted, and neither list
// was the admin-visible one. This module is the ONE list both sides share.
//
// CLIENT-SAFE: no imports from lib/db, lib/api or any server module — this
// file may be imported from client components (same rule as the psp.ts
// adapter-contract block).
//
// NOTE: this is the CHECKOUT method list (PaymentGroup.provider values),
// NOT the PSP adapter registry (PSP_PROVIDERS in lib/psp.ts — the
// sandbox-mock / future-adapter layer). Keep the two concepts separate.
// ============================================================================

export type CheckoutPaymentMethodId =
  | "fpx_toyyibpay"
  | "fpx_curlec"
  | "tng"
  | "grabpay"
  | "card_stripe";

export type CheckoutPaymentMethod = {
  id: CheckoutPaymentMethodId;
  /** Buyer-facing label (pay-method radio on checkout). */
  label: string;
};

/** The buyer-selectable payment methods, in display order. */
export const CHECKOUT_PAYMENT_METHODS: CheckoutPaymentMethod[] = [
  { id: "fpx_toyyibpay", label: "FPX Online Banking" },
  { id: "fpx_curlec", label: "FPX Online Banking (Curlec)" },
  { id: "tng", label: "Touch 'n Go eWallet" },
  { id: "grabpay", label: "GrabPay" },
  { id: "card_stripe", label: "Card (Stripe MY)" },
];

/** Ids the checkout create route accepts (validation lives server-side). */
export const KNOWN_PAYMENT_METHODS: string[] = CHECKOUT_PAYMENT_METHODS.map((m) => m.id);

/** Resolve a buyer-facing label for a stored provider id (order status,
 *  payment screens). Unknown ids return undefined — callers fall back to
 *  the raw id so data is never hidden. */
export function paymentMethodLabel(id: string): string | undefined {
  return CHECKOUT_PAYMENT_METHODS.find((m) => m.id === id)?.label;
}

// ---------------------------------------------------------------------------
// PSP ROUTING MAP + RUNTIME AVAILABILITY (2026-12-12) — which PSP executes
// each checkout method, and the pure filter that applies the per-PSP
// enable/disable switches (Setting `payments.providers.availability`,
// operated from the admin Payment Gateway console).
// ----------------------------------------------------------------------------
// MODEL (three layers, deliberately separate):
//   • catalog    — CHECKOUT_PAYMENT_METHODS above: every method the codebase
//                  knows. Ships with the code (F-14).
//   • routing    — CHECKOUT_METHOD_PSP below: which PSP a method is mapped to.
//                  The map is data; production remaps happen here.
//   • availability — the runtime switches. A method is BUYER-SELECTABLE iff
//                  its mapped PSP is switched ON. Switching a PSP off hides
//                  its methods from the checkout UI and the create route
//                  rejects them (400 PROVIDER_DISABLED). In-flight payment
//                  groups and webhooks are NEVER affected — the gate applies
//                  to NEW checkout method selection only.
//
// Sandbox honesty: every enabled method rides the NomoPay mock rails in the
// sandbox regardless of which PSP it is mapped to; the map records which PSP
// EXECUTES the method in production once that adapter is connected.
// ----------------------------------------------------------------------------

/** Method id → the PSP that executes it (PSP_SPLIT_CANDIDATES ids). */
export const CHECKOUT_METHOD_PSP: Record<CheckoutPaymentMethodId, string> = {
  // The three unnamed sandbox rails ride the default rail — in production
  // they remap to whichever signed PSP takes the default FPX / e-wallet rail.
  fpx_toyyibpay: "mock",
  tng: "mock",
  grabpay: "mock",
  // Provider-branded rails.
  fpx_curlec: "curlec",
  card_stripe: "stripe_my",
};

/** The PSP a method id is routed to (undefined = not in the catalog). */
export function pspForMethod(id: string): string | undefined {
  return (CHECKOUT_METHOD_PSP as Record<string, string>)[id];
}

/** Pure availability filter — the catalog restricted to methods whose mapped
 *  PSP is switched on. Shared by /api/checkout/methods (buyer list),
 *  /api/checkout/create (server gate) and the admin console feed. */
export function filterMethodsByAvailability(
  availability: Record<string, boolean>
): CheckoutPaymentMethod[] {
  return CHECKOUT_PAYMENT_METHODS.filter((m) => availability[CHECKOUT_METHOD_PSP[m.id]] === true);
}
