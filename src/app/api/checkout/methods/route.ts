import { handle, ok } from "@/lib/api";
import { filterMethodsByAvailability } from "@/lib/payment-methods";
import { getPspAvailability } from "@/lib/psp-availability";
import type { CheckoutMethodsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/checkout/methods — the buyer-selectable payment methods RIGHT NOW
// (2026-12-12).
// ----------------------------------------------------------------------------
// The F-14 catalog (lib/payment-methods.ts) filtered by the per-PSP runtime
// switches (Setting payments.providers.availability — the Payment Gateway
// console). A method whose mapped PSP is switched OFF is absent here AND
// rejected by /api/checkout/create (400 PROVIDER_DISABLED), so the buyer list
// and the server gate can never drift.
//
// PUBLIC (no auth — same tier as quote): it exposes method LABELS only, no
// provider state, no PII. force-dynamic so a console switch reflects on the
// very next checkout view — one indexed Setting read per call.
// ============================================================================
export const GET = handle(async () => {
  const availability = await getPspAvailability();
  const data: CheckoutMethodsData = {
    methods: filterMethodsByAvailability(availability).map((m) => ({ id: m.id, label: m.label })),
  };
  return ok(data);
});
