// ============================================================================
// PSP AVAILABILITY — server reader for Setting `payments.providers.availability`
// (2026-12-12). The runtime per-PSP enable/disable switches behind the admin
// Payment Gateway console.
// ----------------------------------------------------------------------------
// READ MODEL (fail-open to the registry default, never to "everything on"):
//   • absent row            → the registry default (which preserves the
//                             pre-rollout buyer list exactly)
//   • malformed/partial row → merge over the default; unknown keys dropped,
//                             non-boolean values ignored (defense in depth —
//                             the settings PUT already validates the shape)
//
// WHO READS IT:
//   • GET /api/checkout/methods      — the buyer-facing method list
//   • POST /api/checkout/create      — the server gate (400 PROVIDER_DISABLED)
//   • GET /api/admin/payment-gateway — the console feed (switch states)
//
// The gate applies to NEW checkout method selection ONLY. In-flight payment
// groups, the simulate rails and webhooks are never affected — a PSP switch
// is an exposure control, not a connector kill-switch.
// ============================================================================

import { db } from "@/lib/db";
import { PSP_SPLIT_CANDIDATES } from "@/lib/psp";
import { settingMetaFor } from "@/lib/settings-registry";

export const PSP_AVAILABILITY_KEY = "payments.providers.availability";

export type PspAvailability = Record<string, boolean>;

/** The registry default for the key, resolved to a full per-PSP map
 *  (every PSP_SPLIT_CANDIDATES id present). */
export function defaultPspAvailability(): PspAvailability {
  const meta = settingMetaFor(PSP_AVAILABILITY_KEY);
  const def =
    meta.field.kind === "provider_map"
      ? meta.field.default
      : { mock: true, stripe_my: true, curlec: true, ipay88: false };
  const out: PspAvailability = {};
  for (const c of PSP_SPLIT_CANDIDATES) out[c.id] = def[c.id] === true;
  return out;
}

/** Current availability — one indexed Setting read, merged over the default. */
export async function getPspAvailability(): Promise<PspAvailability> {
  const row = await db.setting.findUnique({ where: { key: PSP_AVAILABILITY_KEY } });
  const out = defaultPspAvailability();
  if (!row) return out;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(row.valueJson);
  } catch {
    return out;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return out;
  for (const c of PSP_SPLIT_CANDIDATES) {
    const v = (parsed as Record<string, unknown>)[c.id];
    if (typeof v === "boolean") out[c.id] = v;
  }
  return out;
}

// ============================================================================
// PSP INTERLOCK (owner amendment 2026-12-10; refinement 2026-12-12 — returns
// spec §5.7.6, fulfilment spec §7.1.3).
// ----------------------------------------------------------------------------
// Effective auto-process for the C3 instant-cancel refund chain =
//   Setting orders.self_cancel_auto_refund (the GRANT)
//   AND NOT isRealPspActive() (the CONDITION — runtime, request-time).
//
// WHY: marketplace PSP refund EXECUTION does not exist yet (no adapter can
// push a refund to a real provider). The new payment model changes WHERE
// refund money comes from (held money), not the execution gap — so the
// interlock stays necessary, fail-closed: a provider switched ON without a
// working adapter still engages it. The interlock NEVER mutates the setting;
// it overrides at request time and logs a warning. Once refund-capable
// adapters exist, the satisfying condition becomes "refund-capable adapter
// live and healthy" — not merely "provider ON" (documented refinement; the
// current predicate is the conservative Phase-1 form of exactly that rule).
// ============================================================================

/** True when any NON-mock provider is switched ON (fail-closed: ON without a
 *  working adapter still counts as active). */
export async function isRealPspActive(): Promise<boolean> {
  const availability = await getPspAvailability();
  return Object.entries(availability).some(([id, on]) => id !== "mock" && on === true);
}
