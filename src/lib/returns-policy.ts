// ============================================================================
// RETURNS POLICY — single source of truth for the strict, inspection-gated
// return & exchange rules (docs/policy/returns-refunds-cancellations-policy.md
// §5, 2026-12-12 build).
// ----------------------------------------------------------------------------
// Owned here:
//   • the six-code fault taxonomy + per-code gates (§5.2)
//   • the delivery-anchored self-serve window math (§5.3)
//   • the evidence gate: required kinds, data-URL sniff, size/count caps (§5.4)
//   • fee-bearer defaults + one-directional generosity (§5.6)
// Imported by: the buyer return-request route, the seller respond route, the
// admin cancellation queue, and the UI policy helpers.
// ============================================================================

import { getBoolSetting, getIntSetting } from "@/lib/setting-read";

export const WINDOW_DAYS_KEY = "returns.self_serve_window_days";
export const ALLOW_CHANGE_OF_MIND_KEY = "returns.allow_change_of_mind";
export const ALLOW_VARIANT_EXCHANGE_KEY = "returns.allow_variant_exchange";
export const MAX_FEE_MINOR_KEY = "returns.max_fee_minor";

// ---------------------------------------------------------------------------
// Fault taxonomy (§5.2) — three orthogonal dimensions enforced server-side:
// outcome (ReturnRequest.type ∈ return|exchange|cancel) × reason code ×
// cost bearing. faultParty is DERIVED from the code and stored for finance.
// ---------------------------------------------------------------------------

export type FaultParty = "buyer" | "seller";

export type ReasonCode =
  | "defective"
  | "wrong_item"
  | "missing_item"
  | "transit_damaged"
  | "wrong_variant_ordered"
  | "change_of_mind";

export type ReasonCodeMeta = {
  code: ReasonCode;
  faultParty: FaultParty;
  label: string;
  /** Request types this code may be filed as. */
  types: ("return" | "exchange")[];
  /** Extra platform gate beyond the window + evidence (null = always in window). */
  platformGate: "allow_change_of_mind" | "allow_variant_exchange" | null;
};

export const REASON_CODES: ReasonCodeMeta[] = [
  { code: "defective", faultParty: "seller", label: "Damaged / faulty", types: ["return", "exchange"], platformGate: null },
  { code: "wrong_item", faultParty: "seller", label: "Wrong item sent", types: ["return", "exchange"], platformGate: null },
  { code: "missing_item", faultParty: "seller", label: "Missing item", types: ["return", "exchange"], platformGate: null },
  { code: "transit_damaged", faultParty: "seller", label: "Damaged in transit", types: ["return", "exchange"], platformGate: null },
  { code: "wrong_variant_ordered", faultParty: "buyer", label: "Ordered the wrong size, colour or variant", types: ["exchange"], platformGate: "allow_variant_exchange" },
  { code: "change_of_mind", faultParty: "buyer", label: "I don't want it anymore", types: ["return"], platformGate: "allow_change_of_mind" },
];

export function reasonCodeMeta(code: string): ReasonCodeMeta | null {
  return REASON_CODES.find((r) => r.code === code) ?? null;
}

/** Post-delivery statuses that may open a return/exchange (§5.3 — paid/
 * processing/shipped EXIT the return path; the watchdog exception for
 * in-transit parcels is mediation-bound, not a return). */
export const RETURNABLE_STATUSES = ["delivered", "received", "completed"] as const;

// ---------------------------------------------------------------------------
// EFFECTIVE REQUEST TYPE (2026-12-11 UX correction) — what a request MEANS to
// the people using it, derived from the ORDER's lifecycle position rather
// than the raw stored `type`. A request on an order that has not been
// delivered (paid / processing / shipped, incl. legacy rows filed by the
// pre-policy build that allowed returns on unfulfilled orders) is a REFUND:
// there is no parcel in the buyer's hands to send back, so the only possible
// remedy is money back. Post-delivery, the stored type is honest and is kept
// (return = money back after shipping the item, exchange = replacement).
// Shared by the seller queue, the buyer inbox, the seller order detail and
// the dashboard counters so every surface classifies identically.
// ---------------------------------------------------------------------------

/** Order statuses where the buyer physically has (or had) the parcel — the
 *  only statuses under which a stored `return`/`exchange` type is honest. */
export const POST_DELIVERY_STATUSES = ["delivered", "received", "completed"] as const;

/** The buyer-facing / seller-facing meaning of a request given the order's
 *  lifecycle position:
 *  - "refund"    — pre-delivery (nothing to ship back; money-back only)
 *  - "return"    — post-delivery money-back request
 *  - "exchange"  — post-delivery replacement request
 *  Legacy `cancel` rows are always "refund" (they are only ever filed
 *  pre-delivery); a legacy `return`/`exchange` row on an undelivered order
 *  (possible from the pre-2026-12-12 build) is reported as "refund" too. */
export function effectiveRequestType(requestType: string, orderStatus: string | null | undefined): "refund" | "return" | "exchange" {
  const postDelivery = !!orderStatus && (POST_DELIVERY_STATUSES as readonly string[]).includes(orderStatus);
  if (!postDelivery) return "refund";
  if (requestType === "exchange") return "exchange";
  return "return";
}

/** Pre-fulfilment order states under which an approval must run the instant
 *  cancel-refund chain instead of the awaiting_return machine (the order has
 *  no parcel with the buyer — approve == refund now). Mirrors the C3 chain's
 *  CAS guard (paid | processing). */
export const PRE_FULFILMENT_STATUSES = ["paid", "processing"] as const;

// ---------------------------------------------------------------------------
// Window math (§5.3) — anchor deliveredAt ?? receivedAt ?? shippedAt; every
// fallback from deliveredAt is logged by the caller and is conservative
// (never extends the window). The 14-day auto-receipt does NOT extend it.
// ---------------------------------------------------------------------------

export type WindowAnchorRow = {
  orderNumber?: string;
  deliveredAt: Date | null;
  receivedAt: Date | null;
  shippedAt: Date | null;
};

export type WindowEvaluation = {
  anchor: Date;
  anchorSource: "deliveredAt" | "receivedAt" | "shippedAt";
  deadline: Date;
  inWindow: boolean;
};

export function evaluateReturnWindow(order: WindowAnchorRow, windowDays: number, now: Date): WindowEvaluation {
  let anchorSource: WindowEvaluation["anchorSource"] = "shippedAt";
  let anchor: Date | null = null;
  if (order.deliveredAt) {
    anchor = order.deliveredAt;
    anchorSource = "deliveredAt";
  } else if (order.receivedAt && order.shippedAt) {
    // T-13 fix: receivedAt is written by the BUYER's tap — an unpunctual tap
    // must not extend the window. When deliveredAt is missing (legacy/import
    // rows), the anchor is the EARLIER of the buyer tap and the ship date so
    // the fallback is genuinely conservative.
    anchor = order.receivedAt < order.shippedAt ? order.receivedAt : order.shippedAt;
    anchorSource = "receivedAt";
  } else if (order.receivedAt) {
    anchor = order.receivedAt;
    anchorSource = "receivedAt";
  } else if (order.shippedAt) {
    anchor = order.shippedAt;
    anchorSource = "shippedAt";
  }
  if (!anchor) {
    // No post-shipment timestamp at all — treat the window as closed (a
    // delivered-status order always has deliveredAt; this is a data-integrity
    // guard, not a policy path).
    return { anchor: now, anchorSource, deadline: new Date(0), inWindow: false };
  }
  if (anchorSource !== "deliveredAt") {
    console.warn(`[returns-policy] window fallback anchor ${anchorSource} for order ${order.orderNumber ?? "?"} — conservative, never extends`);
  }
  const deadline = new Date(anchor.getTime() + windowDays * 86_400_000);
  return { anchor, anchorSource, deadline, inWindow: now <= deadline };
}

export async function getReturnWindowDays(): Promise<number> {
  return getIntSetting(WINDOW_DAYS_KEY, 7);
}

export async function getMaxFeeMinor(): Promise<number> {
  return getIntSetting(MAX_FEE_MINOR_KEY, 2500);
}

// ---------------------------------------------------------------------------
// Evidence gate (§5.4) — evidenceJson is an array of
// { kind, media } descriptors. Required at CREATION: fault_item (≥1),
// outer_parcel, inner_packaging; batch_serial only when a product on the
// order requires it. shipping_receipt is appended later by the buyer's
// "return shipped" action (or at creation when already shipped back) and is
// required before a shipping reimbursement can be confirmed.
// ---------------------------------------------------------------------------

export const EVIDENCE_KINDS = ["fault_item", "outer_parcel", "inner_packaging", "batch_serial", "shipping_receipt"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export type EvidenceItem = { kind: EvidenceKind; media: string };

/** Per-image cap — matches the POD precedent (validateProofDataUrl). */
export const EVIDENCE_MAX_IMAGE_BYTES = 1_200_000;
/** Per-kind count cap (audit F8). */
export const EVIDENCE_MAX_PER_KIND = 3;
/** Total payload cap per route handler. */
export const EVIDENCE_MAX_TOTAL_BYTES = 6_000_000;

export type EvidenceValidation = {
  ok: boolean;
  /** Per-kind error codes for the 400 envelope (empty when ok). */
  errors: Record<string, string>;
  normalized: EvidenceItem[];
};

export function validateEvidence(
  raw: unknown,
  opts: { requiresSerial: boolean; alreadyShippedBack?: boolean; missingItem?: boolean }
): EvidenceValidation {
  const errors: Record<string, string> = {};
  if (!Array.isArray(raw)) {
    return { ok: false, errors: { evidence: "EVIDENCE_REQUIRED" }, normalized: [] };
  }
  if (raw.length > EVIDENCE_KINDS.length * EVIDENCE_MAX_PER_KIND) {
    return { ok: false, errors: { evidence: "EVIDENCE_TOO_MANY" }, normalized: [] };
  }
  const byKind = new Map<EvidenceKind, string[]>();
  let totalBytes = 0;
  for (const item of raw) {
    if (item == null || typeof item !== "object") {
      errors.evidence = "EVIDENCE_MALFORMED";
      continue;
    }
    const kind = (item as { kind?: unknown }).kind;
    const media = (item as { media?: unknown }).media;
    if (typeof kind !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(kind)) {
      errors.evidence = "EVIDENCE_KIND_INVALID";
      continue;
    }
    if (typeof media !== "string" || !/^data:image\/(png|jpe?g|webp);base64,/i.test(media)) {
      errors[kind] = "EVIDENCE_NOT_IMAGE";
      continue;
    }
    // Rough decoded-size bound: base64 inflates by ~4/3 — enforce on the
    // encoded length scaled down, which upper-bounds the decoded payload.
    const approxBytes = Math.floor((media.length * 3) / 4);
    if (approxBytes > EVIDENCE_MAX_IMAGE_BYTES) {
      errors[kind] = "EVIDENCE_IMAGE_TOO_LARGE";
      continue;
    }
    totalBytes += approxBytes;
    if (totalBytes > EVIDENCE_MAX_TOTAL_BYTES) {
      errors.evidence = "EVIDENCE_TOTAL_TOO_LARGE";
      break;
    }
    const list = byKind.get(kind as EvidenceKind) ?? [];
    if (list.length >= EVIDENCE_MAX_PER_KIND) {
      errors[kind] = "EVIDENCE_TOO_MANY_FOR_KIND";
      continue;
    }
    list.push(media);
    byKind.set(kind as EvidenceKind, list);
  }
  // Required kinds at creation (§5.4): fault_item ≥ 1, outer_parcel, inner_packaging
  // (+ batch_serial when required). shipping_receipt accepted at creation when
  // the buyer already shipped the item back, otherwise appended later.
  // T-10 fix: `missing_item` means NOTHING arrived — there is no outer parcel
  // or inner packaging to photograph. Only the fault-item description applies
  // there (the buyer documents the empty delivery, e.g. the unopened box or
  // the delivery slip); requiring packaging photos blocked legitimate
  // missing-item claims at the door.
  const missingItem = opts.missingItem === true;
  if (!byKind.has("fault_item") || (byKind.get("fault_item") ?? []).length < 1) errors.fault_item = "EVIDENCE_MISSING";
  if (!missingItem && !byKind.has("outer_parcel")) errors.outer_parcel = "EVIDENCE_MISSING";
  if (!missingItem && !byKind.has("inner_packaging")) errors.inner_packaging = "EVIDENCE_MISSING";
  if (opts.requiresSerial && !byKind.has("batch_serial")) errors.batch_serial = "EVIDENCE_MISSING";

  const normalized: EvidenceItem[] = [];
  for (const [kind, medias] of byKind) for (const m of medias) normalized.push({ kind, media: m });

  const ok = Object.keys(errors).length === 0;
  return { ok, errors, normalized };
}

/** Parse a stored evidenceJson without ever throwing (legacy rows may hold
 * the old text-note descriptors — surfaced as-is, never as validated media). */
export function parseStoredEvidence(json: string): { kind: string; media?: string; note?: string }[] {
  try {
    const v = JSON.parse(json);
    if (Array.isArray(v)) {
      return v.filter((x): x is Record<string, unknown> => x != null && typeof x === "object").map((x) => ({
        kind: typeof x.kind === "string" ? x.kind : "note",
        media: typeof x.media === "string" ? x.media : undefined,
        note: typeof x.note === "string" ? x.note : (typeof x === "string" ? x : undefined),
      }));
    }
  } catch {
    /* legacy/absent */
  }
  return [];
}

// ---------------------------------------------------------------------------
// Fee bearing (§5.6) — bearer defaults from the fault party; the seller may
// volunteer to bear MORE (buyer→seller flip allowed) but NEVER less on
// seller-fault codes. One generosity direction only.
// ---------------------------------------------------------------------------

export type FeeBearer = "seller" | "buyer";
export type FeeSettlement = "refund_topup" | "refund_deduction" | "off_platform_recorded";

export function defaultFeeBearer(reasonCode: string): FeeBearer {
  const meta = reasonCodeMeta(reasonCode);
  return meta?.faultParty === "buyer" ? "buyer" : "seller";
}

/** Validate a seller's fee decision at approval. Returns an error code or null. */
export function validateFeeDecision(input: {
  reasonCode: string | null;
  requestedBearer: FeeBearer | null;
  returnFeeMinor: number | null;
  redeliveryFeeMinor: number | null;
  maxFeeMinor: number;
  type: "return" | "exchange";
}): string | null {
  const def = input.reasonCode ? defaultFeeBearer(input.reasonCode) : "seller";
  const bearer = input.requestedBearer ?? def;
  // One-directional generosity: seller → buyer flip on seller-fault codes is rejected.
  if (def === "seller" && bearer === "buyer") return "FEE_BEARER_TOO_LOW";
  for (const fee of [input.returnFeeMinor, input.redeliveryFeeMinor]) {
    // X-5 fix: NaN fails every comparison (NaN < 0 and NaN > max are both
    // false), so a non-numeric fee used to pass this gate silently. Reject
    // non-finite/non-integer values explicitly.
    if (fee != null && !Number.isSafeInteger(fee)) return "FEE_INVALID";
    if (fee != null && (fee < 0 || fee > input.maxFeeMinor)) return "FEE_ABOVE_CAP";
  }
  return null;
}

/** Fee settlement method by context (§5.6 matrix). */
export function settlementFor(type: "return" | "exchange", bearer: FeeBearer): FeeSettlement {
  if (type === "return") return bearer === "seller" ? "refund_topup" : "refund_deduction";
  return "off_platform_recorded"; // Phase 1: exchange legs are record-only (T9 is Phase 2)
}

// ---------------------------------------------------------------------------
// Reason-code gate evaluation (creation time). Reads the platform gates.
// ---------------------------------------------------------------------------

export type ReasonGateResult = { ok: true } | { ok: false; code: string; message: string };

export async function evaluateReasonGate(input: {
  reasonCode: string;
  type: "return" | "exchange";
  productAllowsChangeOfMind: boolean;
}): Promise<ReasonGateResult> {
  const meta = reasonCodeMeta(input.reasonCode);
  if (!meta) return { ok: false, code: "REASON_NOT_ALLOWED", message: "Unknown return reason code" };
  if (!meta.types.includes(input.type)) {
    return {
      ok: false,
      code: "REASON_NOT_ALLOWED",
      message: `Reason '${meta.label}' cannot be filed as a ${input.type}`,
    };
  }
  if (meta.platformGate === "allow_change_of_mind") {
    const platformOn = await getBoolSetting(ALLOW_CHANGE_OF_MIND_KEY, false);
    if (!platformOn || !input.productAllowsChangeOfMind) {
      return { ok: false, code: "REASON_NOT_ALLOWED", message: "Change-of-mind returns are not enabled for this item" };
    }
  }
  if (meta.platformGate === "allow_variant_exchange") {
    const platformOn = await getBoolSetting(ALLOW_VARIANT_EXCHANGE_KEY, true);
    if (!platformOn) {
      return { ok: false, code: "REASON_NOT_ALLOWED", message: "Wrong-variant exchanges are not enabled on the platform" };
    }
  }
  return { ok: true };
}
