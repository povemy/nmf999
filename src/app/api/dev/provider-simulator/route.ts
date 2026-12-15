// ============================================================================
// POST /api/dev/provider-simulator — SANDBOX provider-test-world driver
// ----------------------------------------------------------------------------
// The controlled provider mock DRIVER (spec §13: "use controlled provider
// mocks or dedicated sandbox credentials"). The Curlec and EasyParcel test
// worlds live in the SERVER process (globalThis), so an HTTP surface is the
// only way for the smoke suite / ops to drive provider-side state that the
// platform must then verify independently:
//
//   {action:"curlec.transfer",   providerOrderRef, amountMinor, onHold?}
//   {action:"curlec.release-transfer", transferId}
//   {action:"curlec.capture",    providerOrderRef, amountMinor?, fail?}
//   {action:"easyparcel.advance", awbNumber, status?}   — courier-side event
//   {action:"ep.reset-actual"}                          — clear fault knob
//   {action:"reset"}                                    — clear both worlds
//
// GATE: exactly the simulate-endpoint trust model (FIN-2b): 404 in production
// unless the operator explicitly set Setting psp.mock.enabled=true. The
// endpoint exists so the sandbox has a faithful provider stand-in — it is NOT
// a production payment surface. Rate-limited 20/min/IP.
// ============================================================================
import { handle, ok, ApiError } from "@/lib/api";
import { rateLimit } from "@/lib/ratelimit";
import { mockPspAllowed } from "@/lib/psp";
import {
  testCapturePayment,
  testCreateTransfer,
  testReleaseTransfer,
  testWorld as curlecWorld,
} from "@/lib/psp-adapters/curlec-test";
import { testAdvanceTracking } from "@/lib/shipping-providers/easyparcel-test";

export const dynamic = "force-dynamic";

export const POST = handle(async (req: Request) => {
  const rl = rateLimit(req, { limit: 20, windowMs: 60_000 });
  if (!rl.ok) {
    throw new ApiError(429, "RATE_LIMITED", "Too many simulator requests", { retryAfterSec: rl.retryAfterSec }, { "Retry-After": String(rl.retryAfterSec) });
  }
  if (process.env.NODE_ENV === "production" && !(await mockPspAllowed())) {
    // 404 (not 403): the endpoint simply does not exist in production.
    throw new ApiError(404, "NOT_FOUND", "Not found");
  }

  const body = (await req.json().catch(() => ({}))) as {
    action?: string;
    providerOrderRef?: string;
    transferId?: string;
    amountMinor?: number;
    onHold?: boolean;
    fail?: boolean;
    awbNumber?: string;
    status?: string;
  };
  const action = String(body.action ?? "");

  switch (action) {
    case "curlec.transfer": {
      const providerOrderRef = String(body.providerOrderRef ?? "");
      const amountMinor = Math.round(Number(body.amountMinor ?? 0));
      if (!providerOrderRef || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        throw new ApiError(400, "VALIDATION", "providerOrderRef and positive integer amountMinor are required");
      }
      const t = testCreateTransfer({ providerOrderId: providerOrderRef, amountMinor, recipient: "seller-linked-account", onHold: body.onHold ?? true });
      return ok({ transferId: t.id, status: t.status, onHold: t.on_hold, amountMinor: t.amount });
    }
    case "curlec.release-transfer": {
      const transferId = String(body.transferId ?? "");
      if (!transferId) throw new ApiError(400, "VALIDATION", "transferId is required");
      const t = testReleaseTransfer(transferId);
      if (!t) throw new ApiError(404, "NOT_FOUND", "Unknown transfer");
      return ok({ transferId: t.id, status: t.status, onHold: t.on_hold });
    }
    case "curlec.capture": {
      const providerOrderRef = String(body.providerOrderRef ?? "");
      if (!providerOrderRef) throw new ApiError(400, "VALIDATION", "providerOrderRef is required");
      const p = testCapturePayment({ providerOrderId: providerOrderRef, amountMinor: body.amountMinor, fail: body.fail === true });
      return ok({ paymentId: p.id, status: p.status, amountMinor: p.amount });
    }
    case "easyparcel.advance": {
      const awb = String(body.awbNumber ?? "");
      if (!awb) throw new ApiError(400, "VALIDATION", "awbNumber is required");
      const events = testAdvanceTracking(awb, body.status != null ? String(body.status) : undefined);
      return ok({ awbNumber: awb, latest: events[events.length - 1]?.status ?? null, eventCount: events.length });
    }
    case "reset": {
      curlecWorld.reset();
      return ok({ reset: true });
    }
    default:
      throw new ApiError(400, "VALIDATION", "action must be one of curlec.transfer | curlec.release-transfer | curlec.capture | easyparcel.advance | reset");
  }
});
