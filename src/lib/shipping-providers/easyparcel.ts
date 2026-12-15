// ============================================================================
// EASYPARCEL ADAPTER — payment-routing hardening Phase 4
// ============================================================================
// NOMOFEE's Master EasyParcel account integration behind the ShippingProvider
// contract (types.ts). Two execution modes, one code path:
//
//   REAL mode (EASYPARCEL_API_KEY present): REST over fetch against the
//   EasyParcel API (base URL env-configurable EASYPARCEL_API_BASE so ops can
//   pin the merchant-approved endpoint without code changes) — rate check,
//   order submit, order payment, AWB retrieval, bulk tracking. Basic
//   provider key auth (api_key in the payload / header per the documented
//   surface). FAIL CLOSED: without the key NOTHING calls the network, every
//   capability throws SHIPPING_NOT_CONFIGURED, and the ship route falls back
//   to refusing an easyparcel booking (never a silent mock fallback — unlike
//   the payment side, shipping has no legacy mock alias for easyparcel).
//
//   TEST mode (EASYPARCEL_TEST_MODE=1): the deterministic test world
//   (easyparcel-test.ts) behind the same seams — the REAL two-phase booking,
//   idempotency and timeout-recovery logic is what the suites exercise;
//   only the HTTP transport is simulated. Evidence class: SIMULATED.
//
// Master-account discipline (spec §4.2/6.3): credentials are the PLATFORM's
// (NOMOFEE master account), never seller-side; the quoted and ACTUAL shipping
// costs in every response are authoritative provider data — the cost
// reconciliation (lib/shipping-cost.ts) consumes actualCostMinor from here.
// ============================================================================

import {
  PspAdapterError,
} from "@/lib/psp";
import { admissionGate, type Admission } from "@/lib/admission";
import type {
  ShippingBookingInput,
  ShippingBookingResult,
  ShippingProvider,
  ShippingProviderQuote,
  ShippingQuoteRequest,
  ShippingTrackEvent,
} from "./types";
import {
  easyparcelTestModeActive,
  easyparcelTestModeEnabled,
  testAdvanceTracking,
  testBookShipment,
  testQuoteRates,
  testRecoverBooking,
  testTrackShipment,
} from "./easyparcel-test";

const EASYPARCEL_API_BASE = process.env.EASYPARCEL_API_BASE || "https://api.easyparcel.com";

// PART 2 / P2-CHG-E1 — provider transport timeout (was: bare fetch, no
// timeout — a hung EasyParcel endpoint would stall the seller's ship request
// and the two-phase booking indefinitely). Default 15 s covers the submit+pay
// pair; the ship route's timeout discipline (recoverBooking → honest unknown)
// takes over on abort. Env-overridable.
const EASYPARCEL_TIMEOUT_MS = Number(process.env.EASYPARCEL_TIMEOUT_MS ?? 15_000);

// PART 2 / P2-CHG-C3 — bounded admission for EasyParcel booking attempts.
// Budget 2 in-flight (master-account politeness + one pool-share for the
// seller-facing request), bounded queue 16, wait 10 s. The busy error is
// constructed by the CALLER (the ship route) so this module stays free of
// server-only imports (client-graph discipline). Registered under one
// process-wide name via lib/admission.ts.
export function easyparcelBookingGate() {
  return admissionGate("easyparcel-booking", {
    maxInflight: Number(process.env.EASYPARCEL_BOOKING_MAX_INFLIGHT ?? 2),
    maxWaiting: Number(process.env.EASYPARCEL_BOOKING_MAX_WAITING ?? 16),
    waitMs: Number(process.env.EASYPARCEL_BOOKING_WAIT_MS ?? 10_000),
  });
}
export type { Admission };

export class ShippingProviderError extends PspAdapterError {}

function isEasyparcelConfigured(): boolean {
  return Boolean(process.env.EASYPARCEL_API_KEY) || easyparcelTestModeEnabled();
}

/** Async active check: env key OR env test mode OR the Setting-backed test-mode
 *  toggle — the runtime activation decision for every route call site. */
export async function isEasyparcelActive(): Promise<boolean> {
  return Boolean(process.env.EASYPARCEL_API_KEY) || easyparcelTestModeEnabled() || (await easyparcelTestModeActive());
}

/** POST JSON to the EasyParcel API surface (bounded by EASYPARCEL_TIMEOUT_MS). */
async function epPost<T>(path: string, payload: Record<string, unknown>): Promise<T> {
  const key = process.env.EASYPARCEL_API_KEY;
  if (!key) {
    throw new ShippingProviderError(503, "SHIPPING_NOT_CONFIGURED", "EASYPARCEL_API_KEY is not configured");
  }
  let res: Response;
  try {
    res = await fetch(`${EASYPARCEL_API_BASE}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(EASYPARCEL_TIMEOUT_MS),
    });
  } catch (e) {
    throw new ShippingProviderError(502, "SHIPPING_UPSTREAM_ERROR", `EasyParcel ${path} unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
  if (!res.ok || (json as { error?: { message?: string } }).error) {
    const msg = (json as { error?: { message?: string } }).error?.message ?? res.statusText;
    throw new ShippingProviderError(502, "SHIPPING_UPSTREAM_ERROR", `EasyParcel ${path} failed (${res.status}): ${msg}`);
  }
  return json;
}

// ---------------------------------------------------------------------------
// Capability 1 — rate quotation (master-account server-side pricing)
// ---------------------------------------------------------------------------

type EpRate = { courier_code?: string; courier_name?: string; service_level?: string; price?: number; currency?: string; eta_min?: number; eta_max?: number };

async function quoteRates(input: ShippingQuoteRequest): Promise<ShippingProviderQuote[]> {
  if (easyparcelTestModeEnabled() || (await easyparcelTestModeActive())) return testQuoteRates(input);
  const res = await epPost<{ rates?: EpRate[] }>("/rates/bulk", {
    from_postcode: input.pickupPostcode,
    to_postcode: input.deliveryPostcode,
    weight_kg: Math.max(0.1, Math.round(input.weightGrams / 100) / 10),
    parcel_quantity: Math.max(1, input.itemCount),
  });
  const rates = res.rates ?? [];
  return rates
    .filter((r) => r.price != null && Number.isFinite(Number(r.price)) && Number(r.price) > 0)
    .map((r) => ({
      rateId: `easyparcel:${r.courier_code ?? "unknown"}:${r.service_level ?? "standard"}`,
      providerId: "easyparcel",
      courierCode: r.courier_code ?? "unknown",
      courierName: r.courier_name ?? r.courier_code ?? "EasyParcel courier",
      serviceLevel: r.service_level ?? "standard",
      priceMinor: Math.round(Number(r.price)), // provider prices arrive in sen-compatible minor units per documented surface; ops pins the exact unit via API version
      currency: r.currency ?? "MYR",
      etaDaysMin: r.eta_min ?? undefined,
      etaDaysMax: r.eta_max ?? undefined,
    }));
}

// ---------------------------------------------------------------------------
// Capability 2 — two-phase booking (submit + pay) against the master account
// ---------------------------------------------------------------------------

type EpBooking = { order_ref?: string; awb?: string; courier_name?: string; tracking_url?: string; label_url?: string; price?: number; currency?: string; status?: string };

async function bookShipment(input: ShippingBookingInput): Promise<ShippingBookingResult> {
  if (easyparcelTestModeEnabled() || (await easyparcelTestModeActive())) return testBookShipment(input);

  // Phase 1 — submit the order (idempotent per bookingOpId: the reference rides
  // the provider payload so a retry converges on the same provider order).
  const submitted = await epPost<EpBooking>("/orders/submit", {
    reference: input.bookingOpId,
    order_ref: input.orderRef,
    from_postcode: input.pickupPostcode,
    to_postcode: input.deliveryPostcode,
    weight_kg: Math.max(0.1, Math.round(input.weightGrams / 100) / 10),
    courier_code: input.quote.courierCode,
    service_level: input.quote.serviceLevel,
    receiver_name: input.recipient.name,
    receiver_phone: input.recipient.phone ?? "",
    receiver_address: input.recipient.address ?? "",
    receiver_postcode: input.recipient.postcode ?? input.deliveryPostcode,
    sender_name: input.sender.name,
    sender_phone: input.sender.phone ?? "",
    sender_postcode: input.sender.postcode,
  });
  if (!submitted.order_ref) {
    throw new ShippingProviderError(502, "SHIPPING_UPSTREAM_ERROR", "EasyParcel submit returned no order reference");
  }

  // Phase 2 — pay for the booking from the MASTER account (charge lands here;
  // the ACTUAL cost is whatever the provider charges, not the quote).
  const paid = await epPost<EpBooking & { paid?: boolean }>("/orders/pay", {
    order_ref: submitted.order_ref,
    reference: input.bookingOpId,
  });
  const actual = paid.price ?? submitted.price;
  if (actual == null || !Number.isFinite(Number(actual))) {
    throw new ShippingProviderError(502, "SHIPPING_UPSTREAM_ERROR", "EasyParcel booking returned no actual charge — refusing to guess the cost");
  }
  return {
    providerRef: submitted.order_ref,
    awbNumber: paid.awb ?? submitted.awb ?? "",
    courierName: paid.courier_name ?? input.quote.courierName,
    trackingUrl: paid.tracking_url,
    labelUrl: paid.label_url,
    actualCostMinor: Math.round(Number(actual)),
    currency: paid.currency ?? "MYR",
  };
}

// ---------------------------------------------------------------------------
// Capability 3 — authoritative tracking
// ---------------------------------------------------------------------------

type EpTrack = { status?: string; description?: string; timestamp?: string };

async function trackShipment(awbNumber: string): Promise<ShippingTrackEvent[]> {
  if (easyparcelTestModeEnabled() || (await easyparcelTestModeActive())) return testTrackShipment(awbNumber);
  const res = await epPost<{ trackings?: EpTrack[] }>("/trackings/bulk", { awb: awbNumber });
  return (res.trackings ?? []).map((t) => ({
    status: t.status ?? "",
    description: t.description,
    occurredAt: t.timestamp ? new Date(t.timestamp) : undefined,
  }));
}

// ---------------------------------------------------------------------------
// Capability 4 — timeout recovery (query BEFORE retry — spec §6.3)
// ---------------------------------------------------------------------------

async function recoverBooking(bookingOpId: string): Promise<ShippingBookingResult | null> {
  if (easyparcelTestModeEnabled() || (await easyparcelTestModeActive())) return testRecoverBooking(bookingOpId);
  // Real mode: order lookup by business reference. When the documented lookup
  // cannot confirm a booking, return null — HONEST UNKNOWN; the caller keeps
  // the shipment in PENDING_BOOKING for ops reconciliation instead of re-booking
  // (a duplicate AWB can never be minted from an ambiguous timeout).
  try {
    const res = await epPost<{ order?: EpBooking }>("/orders/status", { reference: bookingOpId });
    const o = res.order;
    if (o?.order_ref && o.price != null) {
      return {
        providerRef: o.order_ref,
        awbNumber: o.awb ?? "",
        courierName: o.courier_name ?? "",
        trackingUrl: o.tracking_url,
        labelUrl: o.label_url,
        actualCostMinor: Math.round(Number(o.price)),
        currency: o.currency ?? "MYR",
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Test-rail helper: advance the test world's tracking (sandbox cron/driver). */
export const easyparcelTestAdvance = testAdvanceTracking;

// ---------------------------------------------------------------------------
// Adapter registration object
// ---------------------------------------------------------------------------

export const easyparcelProvider: ShippingProvider = {
  id: "easyparcel",
  label: "EasyParcel (master account)",
  isConfigured: isEasyparcelConfigured,
  quoteRates,
  bookShipment,
  trackShipment,
  recoverBooking,
};

/** Resolve the shipping provider for a provider id (null + reason when the
 *  provider is unknown or unconfigured — the caller decides fallback policy). */
export function resolveShippingProvider(providerId: string): { provider: ShippingProvider | null; reason?: string } {
  if (providerId === "easyparcel") {
    if (!isEasyparcelConfigured()) return { provider: null, reason: "not_configured" };
    return { provider: easyparcelProvider };
  }
  return { provider: null, reason: "unknown_provider" };
}

/** Async provider resolution incl. the Setting-backed test-mode toggle — the
 *  runtime activation decision (no restart needed to enable the rail). */
export async function resolveShippingProviderAsync(providerId: string): Promise<{ provider: ShippingProvider | null; reason?: string }> {
  if (providerId === "easyparcel") {
    if (!(await isEasyparcelActive())) return { provider: null, reason: "not_configured" };
    return { provider: easyparcelProvider };
  }
  return { provider: null, reason: "unknown_provider" };
}
