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
// spec §5.7.6, fulfilment spec §7.1.3; predicate refinement 2026-12-11).
// ----------------------------------------------------------------------------
// Effective auto-process for the C3 instant-cancel refund chain =
//   Setting orders.self_cancel_auto_refund (the GRANT)
//   AND NOT isRealPspActive() (the CONDITION — runtime, request-time).
//
// WHY: marketplace PSP refund EXECUTION does not exist yet (no adapter can
// push a refund to a real provider). The new payment model changes WHERE
// refund money comes from (held money), not the execution gap — so the
// interlock stays necessary, fail-closed. The interlock NEVER mutates the
// setting; it overrides at request time and logs a warning. Once
// refund-capable adapters exist, the satisfying condition becomes
// "refund-capable adapter live and healthy".
//
// PREDICATE REFINEMENT (2026-12-11): "real PSP active" now requires the
// provider to be switched ON **and carry STAGED credentials** — the
// documented "refund-capable adapter live and healthy" direction. A provider
// switched ON with NO credentials cannot route real money (the adapter runs
// every uncredentialed rail on the simulated sandbox path — see
// psp-adapter.ts), so its orders hold simulated ledger money and ledger-only
// auto-refunds are complete and honest. Engaging the interlock for
// uncredentialed providers dead-ends EVERY refund into admin processing in
// sandbox/staging environments (the exact owner-observed NM-103707 case:
// auto-refund expected, silently degraded). Fail-closed is preserved where it
// matters: any staged credential (sandbox or live) still counts as real —
// once keys exist the adapter may route through the connector, so refunds
// degrade to the admin path.
// ============================================================================

/** True when any NON-mock provider is switched ON AND has a staged
 *  credential row (the adapter's ready-to-route signal). Uncredentialed
 *  providers run on the simulated rails and do not count. */
export async function isRealPspActive(): Promise<boolean> {
  const availability = await getPspAvailability();
  const enabled = Object.entries(availability).filter(([id, on]) => id !== "mock" && on === true);
  if (enabled.length === 0) return false;
  const staged = await db.pspCredential.findMany({
    where: { status: "staged" },
    select: { provider: true },
  });
  const credentialed = new Set(staged.map((r) => r.provider));
  return enabled.some(([id]) => credentialed.has(id));
}
