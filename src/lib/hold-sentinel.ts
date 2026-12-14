// ============================================================================
// HOLD SENTINEL — client-safe mirror of lib/collection-release.ts
// ----------------------------------------------------------------------------
// The event-based payout hold (fulfilment policy §6.3) parks a ledger line's
// availableAt at a FAR-FUTURE SENTINEL (2999-12-31) because it is not released
// by a date at all: only the courier's collection confirmation — or the
// delivered/received backstops, or a refund starting — matures it
// (releasePayoutHold is the single sanctioned mutator). The 2999 date is
// DELIBERATE deep machinery, never a data error.
//
// UI CONTRACT (the reason this module exists): everywhere a raw date would
// leak to a human ("31 Dec 2999, 08:00" — as the admin Ledger Explorer used
// to print), render the phrase "Awaiting shipment confirmation" instead.
// The seller pending-releases surface has always honoured this; this shared
// helper extends the same guard to the admin ledger/wallet surfaces.
//
// This module must stay import-free (no db, no server deps) so "use client"
// components can use it without dragging the Prisma client into the bundle —
// lib/collection-release.ts (the authoritative HOLD_SENTINEL_DATE) cannot be
// imported client-side for exactly that reason. The constant mirrors
// "2999-12-31T00:00:00.000Z" and MUST stay byte-identical to it.
// ============================================================================

/** Mirror of HOLD_SENTINEL_DATE (lib/collection-release.ts). Do not diverge. */
export const HOLD_SENTINEL_MS = Date.parse("2999-12-31T00:00:00.000Z");

/** Human phrase rendered wherever a sentinel availableAt would leak a date. */
export const HOLD_AWAITING_LABEL = "Awaiting shipment confirmation";

/** Is this availableAt the event-based hold sentinel (or beyond it)?
 *  Defensive bound mirrors the seller-side guard (year ≥ 2990 tolerance):
 *  a stale or future-shifted payload still renders the waiting phrase
 *  instead of a nonsense date such as "releases in 359,640 days". */
export function isHoldSentinel(v: string | Date | null | undefined): boolean {
  if (v == null) return false;
  const t = typeof v === "string" ? Date.parse(v) : v.getTime();
  if (Number.isNaN(t)) return false;
  return new Date(t).getFullYear() >= 2990;
}
