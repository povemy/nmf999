import { handle, ok } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { tickShipments } from "@/lib/shipping";
import type { ShippingTickData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/shipping/tick — advances EVERY active mock shipment one realistic
// step (cron-ish sweep for the sandbox).
//
// SECURITY_AUDIT F-04 remediation: this was the ONLY unauthenticated,
// CSRF-exempt, DB-mutating route on the platform (an anonymous caller could
// force-advance every seller's fulfillment lifecycle — DELIVERED transitions
// release affiliate commissions and start payout clocks). It now carries the
// SAME shared-secret gate as its 8 cron siblings: assertCronAuth requires the
// x-cron-secret header whenever CRON_SECRET is configured (fail-closed 503 in
// production, dev-open only when the secret is deliberately unset). No
// frontend affordance ever called this endpoint (verified — advancement also
// happens lazily on buyer order reads and via the scheduler's
// order-maintenance cron), so nothing user-facing changes. The in-process
// throttle stays as a stampede guard behind the auth gate.
const TICK_THROTTLE_MS = 1_500;

export const POST = handle(async (req: Request) => {
  assertCronAuth(req);
  const g = globalThis as Record<string, unknown>;
  const last = typeof g.__shippingTickAt === "number" ? g.__shippingTickAt : 0;
  const now = Date.now();
  if (now - last < TICK_THROTTLE_MS) {
    const throttled: ShippingTickData = { advanced: 0, throttled: true, results: [] };
    return ok(throttled);
  }
  g.__shippingTickAt = now;
  const result = await tickShipments();
  const payload: ShippingTickData = { ...result, throttled: false };
  return ok(payload);
});
