// ============================================================================
// EASYPARCEL TEST WORLD — deterministic in-process simulator (sandbox only)
// ============================================================================
// Same discipline as the Curlec test world (psp-adapters/curlec-test.ts): the
// smoke/exploit suites must exercise the REAL two-phase booking + payment +
// actual-cost reconciliation paths through the REAL adapter code; only the
// HTTP transport is simulated. Gated by EASYPARCEL_TEST_MODE=1 (dev/test only,
// never production without the psp.mock.enabled opt-in at the entry points).
//
// Determinism + fault hooks:
//   • Rate card mirrors the mock courier structure so seller-facing UX is
//     familiar, but ids are provider-scoped ("easyparcel:{code}:{level}").
//   • Booking actual-cost behaviour is controllable for the spec §13 PHASE 3
//     cases: EASYPARCEL_TEST_ACTUAL="under" (−6.25%) / "over" (+18.75%) /
//     default = exact quote price.
//   • Bookings are stored by bookingOpId — recoverBooking(bookingOpId) is the
//     timeout-recovery truth source (retry never re-books a succeeded op).
// ============================================================================

import type {
  ShippingBookingInput,
  ShippingBookingResult,
  ShippingProviderQuote,
  ShippingQuoteRequest,
  ShippingTrackEvent,
} from "./types";

export const EASYPARCEL_TEST_MODE_ENV = "EASYPARCEL_TEST_MODE";

export function easyparcelTestModeEnabled(): boolean {
  const v = process.env[EASYPARCEL_TEST_MODE_ENV];
  return v === "1" || v === "true";
}

/** Setting-backed test-mode toggle (ops rail — no restart needed): TRUE when
 *  env OR Setting easyparcel.test_mode is explicitly true. */
export const EASYPARCEL_TEST_MODE_SETTING_KEY = "easyparcel.test_mode";

export async function easyparcelTestModeActive(): Promise<boolean> {
  if (easyparcelTestModeEnabled()) return true;
  try {
    const { db } = await import("@/lib/db");
    const { parseJson } = await import("@/lib/json");
    const row = await db.setting.findUnique({ where: { key: EASYPARCEL_TEST_MODE_SETTING_KEY } });
    return parseJson<boolean>(row?.valueJson, false) === true;
  } catch {
    return false;
  }
}

/** Test-mode fault knob for actual-cost reconciliation cases. Env only (sync). */
export function easyparcelTestActualBehaviour(): "exact" | "under" | "over" {
  const v = process.env.EASYPARCEL_TEST_ACTUAL;
  if (v === "under") return "under";
  if (v === "over") return "over";
  return "exact";
}

const EP_COURIERS: { code: string; name: string; serviceLevel: string; baseMinor: number; perKgMinor: number; etaMin: number; etaMax: number }[] = [
  { code: "poslaju", name: "Pos Laju", serviceLevel: "standard", baseMinor: 600, perKgMinor: 150, etaMin: 2, etaMax: 4 },
  { code: "jt", name: "J&T Express", serviceLevel: "standard", baseMinor: 550, perKgMinor: 140, etaMin: 2, etaMax: 5 },
  { code: "citylink", name: "City-Link", serviceLevel: "standard", baseMinor: 650, perKgMinor: 160, etaMin: 1, etaMax: 3 },
];

const MALAYSIA_WEST = new Set(["selangor", "kuala lumpur", "putrajaya", "negeri sembilan", "melaka", "johor", "perak", "penang", "kedah", "perlis", "pahang"]);

function eastSurcharge(state?: string | null): boolean {
  const s = (state ?? "").toLowerCase();
  return s.length > 0 && !MALAYSIA_WEST.has(s);
}

type TestBooking = {
  bookingOpId: string;
  providerRef: string;
  awbNumber: string;
  courierCode: string;
  courierName: string;
  quotedMinor: number;
  actualCostMinor: number;
  currency: string;
  orderRef: string;
  createdAt: number;
};

type TestTrack = { awbNumber: string; events: { status: string; description: string; at: number }[] };

const g = globalThis as typeof globalThis & { __epTestWorld?: Map<string, unknown> };

function world(): Map<string, unknown> {
  g.__epTestWorld ??= new Map<string, unknown>();
  return g.__epTestWorld;
}

function bookings(): TestBooking[] {
  const w = world();
  if (!w.has("bookings")) w.set("bookings", [] as TestBooking[]);
  return w.get("bookings") as TestBooking[];
}

function tracks(): TestTrack[] {
  const w = world();
  if (!w.has("tracks")) w.set("tracks", [] as TestTrack[]);
  return w.get("tracks") as TestTrack[];
}

function tok(prefix: string): string {
  return `${prefix}_${Math.floor(Math.random() * 1e9).toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function weightBandMinor(baseMinor: number, perKgMinor: number, weightGrams: number): number {
  const kg = Math.max(1, Math.ceil(weightGrams / 1000));
  return baseMinor + (kg - 1) * perKgMinor;
}

/** Rate quotation — provider-scoped deterministic card (server-side only). */
export function testQuoteRates(input: ShippingQuoteRequest): ShippingProviderQuote[] {
  const east = eastSurcharge(input.deliveryState);
  return EP_COURIERS.map((c) => {
    const base = weightBandMinor(c.baseMinor, c.perKgMinor, Math.max(1, Math.round(input.weightGrams)));
    const priceMinor = Math.round(east ? base * 1.25 : base);
    return {
      rateId: `easyparcel:${c.code}:${c.serviceLevel}`,
      providerId: "easyparcel",
      courierCode: c.code,
      courierName: c.name,
      serviceLevel: c.serviceLevel,
      priceMinor,
      currency: "MYR",
      etaDaysMin: c.etaMin + (east ? 1 : 0),
      etaDaysMax: c.etaMax + (east ? 2 : 0),
    };
  });
}

/** Two-phase booking — submit + pay happen together in the test world (the
 *  real adapter issues them as two provider calls). Idempotent per bookingOpId:
 *  a repeated call returns the SAME booking, never a second AWB. */
/** Setting-backed fault knob (easyparcel.test_actual: "under"|"over"|"exact")
 *  — env first, then the DB toggle (no restart needed). Used by the smoke
 *  suite to drive the §13 PHASE 3 CASE A / CASE B cost-reconciliation
 *  fixtures through the live server. */
export const EASYPARCEL_TEST_ACTUAL_SETTING_KEY = "easyparcel.test_actual";

export async function easyparcelTestActualBehaviourAsync(): Promise<"exact" | "under" | "over"> {
  if (process.env.EASYPARCEL_TEST_ACTUAL) return easyparcelTestActualBehaviour();
  try {
    const { db } = await import("@/lib/db");
    const { parseJson } = await import("@/lib/json");
    const row = await db.setting.findUnique({ where: { key: EASYPARCEL_TEST_ACTUAL_SETTING_KEY } });
    const v = parseJson<string>(row?.valueJson, "");
    if (v === "under" || v === "over") return v;
    return "exact";
  } catch {
    return "exact";
  }
}

/** Two-phase booking — submit + pay happen together in the test world (the
 *  real adapter issues them as two provider calls). Idempotent per bookingOpId:
 *  a repeated call returns the SAME booking, never a second AWB. */
export async function testBookShipment(input: ShippingBookingInput): Promise<ShippingBookingResult> {
  const existing = bookings().find((b) => b.bookingOpId === input.bookingOpId);
  if (existing) return existingResult(existing);

  const behaviour = await easyparcelTestActualBehaviourAsync();
  const quoted = input.quote.priceMinor;
  const actualCostMinor =
    behaviour === "under" ? Math.round(quoted * 0.9375) : behaviour === "over" ? Math.round(quoted * 1.5) : quoted;

  const courier = EP_COURIERS.find((c) => c.code === input.quote.courierCode) ?? EP_COURIERS[0];
  const booking: TestBooking = {
    bookingOpId: input.bookingOpId,
    providerRef: tok("EP"),
    awbNumber: `EP${Date.now().toString().slice(-8)}${Math.floor(Math.random() * 900 + 100)}`,
    courierCode: courier.code,
    courierName: courier.name,
    quotedMinor: quoted,
    actualCostMinor,
    currency: "MYR",
    orderRef: input.orderRef,
    createdAt: Date.now(),
  };
  bookings().push(booking);
  tracks().push({
    awbNumber: booking.awbNumber,
    events: [{ status: "BOOKED", description: "Booking confirmed (test world)", at: Date.now() }],
  });
  return existingResult(booking);
}

function existingResult(b: TestBooking): ShippingBookingResult {
  return {
    providerRef: b.providerRef,
    awbNumber: b.awbNumber,
    courierName: b.courierName,
    trackingUrl: `https://track.easyparcel.test/${b.awbNumber}`,
    labelUrl: `https://label.easyparcel.test/${b.awbNumber}`,
    actualCostMinor: b.actualCostMinor,
    currency: b.currency,
  };
}

/** Timeout recovery — the truth source for "did the original op succeed?". */
export function testRecoverBooking(bookingOpId: string): ShippingBookingResult | null {
  const b = bookings().find((x) => x.bookingOpId === bookingOpId);
  return b ? existingResult(b) : null;
}

/** Advance a shipment's tracking by one step (courier-side simulation). */
export function testAdvanceTracking(awbNumber: string, status?: string): ShippingTrackEvent[] {
  const t = tracks().find((x) => x.awbNumber === awbNumber);
  if (!t) return [];
  const seq = ["BOOKED", "PICKED_UP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED"];
  const next = status ?? seq[Math.min(seq.length - 1, t.events.length)];
  t.events.push({ status: next, description: `${next} (test world)`, at: Date.now() });
  return t.events.map((e) => ({ status: e.status, description: e.description, occurredAt: new Date(e.at) }));
}

/** Authoritative tracking query. */
export function testTrackShipment(awbNumber: string): ShippingTrackEvent[] {
  const t = tracks().find((x) => x.awbNumber === awbNumber);
  if (!t) return [];
  return t.events.map((e) => ({ status: e.status, description: e.description, occurredAt: new Date(e.at) }));
}

export const epTestWorld = {
  reset(): void {
    world().clear();
  },
  findBookingByOrder(orderRef: string): TestBooking | null {
    return bookings().find((b) => b.orderRef === orderRef) ?? null;
  },
};
