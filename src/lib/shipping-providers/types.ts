// ============================================================================
// SHIPPING PROVIDER LAYER — payment-routing hardening Phase 4
// ============================================================================
// The abstraction the mock courier (src/lib/shipping.ts) never had: a typed
// provider surface for the NOMOFEE Master EasyParcel account model. The mock
// courier stays exactly as-is (mock provider semantics preserved); real
// providers register against THIS contract:
//   • quoteRates      — rate quotation (pickup postcode → delivery postcode,
//                        weight, dimensions; server-side only — NEVER client
//                        submitted fees)
//   • bookShipment    — two-phase booking (submit + pay) against the master
//                        account; idempotent per bookingOpId; returns the ACTUAL
//                        shipping charge from the authoritative provider response
//   • trackShipment   — authoritative tracking status query
//   • recoverBooking  — timeout recovery: query whether a booking operation
//                        already succeeded BEFORE any retry (a network timeout
//                        is NOT proof the provider failed — spec §6.3)
// ============================================================================

/** Provider-scoped rate quotation (server-derived — client fees are never trusted). */
export type ShippingProviderQuote = {
  /** Provider-scoped unique rate reference (e.g. "easyparcel:poslaju:standard"). */
  rateId: string;
  providerId: string;
  courierCode: string;
  courierName: string;
  serviceLevel: string;
  priceMinor: number;
  currency: string;
  etaDaysMin?: number;
  etaDaysMax?: number;
};

export type ShippingQuoteRequest = {
  pickupPostcode: string;
  deliveryPostcode: string;
  deliveryState?: string | null;
  weightGrams: number;
  itemCount: number;
};

export type ShippingBookingInput = {
  /** Unique internal claim id (Shipment.bookingOpId) — provider-side idempotency key. */
  bookingOpId: string;
  /** Internal order number (business reference on the provider booking). */
  orderRef: string;
  quote: ShippingProviderQuote;
  pickupPostcode: string;
  deliveryPostcode: string;
  weightGrams: number;
  recipient: {
    name: string;
    phone?: string | null;
    address?: string | null;
    postcode?: string | null;
    city?: string | null;
    state?: string | null;
  };
  sender: {
    name: string;
    phone?: string | null;
    postcode: string;
  };
};

export type ShippingBookingResult = {
  /** Provider booking/order reference (stored on Shipment.providerRef). */
  providerRef: string;
  awbNumber: string;
  courierName: string;
  trackingUrl?: string;
  labelUrl?: string;
  /** The ACTUAL shipping charge from the authoritative provider response (sen). */
  actualCostMinor: number;
  currency: string;
};

export type ShippingTrackEvent = {
  status: string;
  description?: string;
  occurredAt?: Date;
};

export interface ShippingProvider {
  id: string;
  label: string;
  /** True when the provider's credentials/config are present. */
  isConfigured(): boolean;
  quoteRates(input: ShippingQuoteRequest): Promise<ShippingProviderQuote[]>;
  bookShipment(input: ShippingBookingInput): Promise<ShippingBookingResult>;
  trackShipment(awbNumber: string): Promise<ShippingTrackEvent[]>;
  /** Timeout recovery: did this booking operation already succeed at the
   *  provider? Null when unknown (never fabricate a result). */
  recoverBooking(bookingOpId: string): Promise<ShippingBookingResult | null>;
}

/** Deterministic result of a resolved provider selection (never throws). */
export type ResolvedShippingProvider = {
  provider: ShippingProvider | null;
  /** Why null: "not_configured" | "unknown_provider". */
  reason?: string;
};
