// ============================================================================
// PSP PRODUCTION-ADAPTER REGISTRY — SERVER-ONLY (payment-routing Phase 3)
// ----------------------------------------------------------------------------
// psp.ts stays CLIENT-LIGHT (types + the sync mock registry — imported by
// settings-registry/admin components). Real adapters import node:crypto and
// (Curlec) the credential vault → db → api.ts chain, and the bundler traces
// even DYNAMIC imports statically into the client graph — so the lazy
// production registry lives HERE, imported exclusively by server call sites
// (webhook processor, checkout create, simulate, settlement worker, refund
// resolution). This module must NEVER be imported from a client component.
// ============================================================================
import { resolvePspProvider, type PspProvider } from "@/lib/psp";

const PSP_LAZY_ADAPTERS: Record<string, () => Promise<PspProvider>> = {
  stripe_my: () => import("./psp-adapters/stripe-my").then((m) => m.stripeMyAdapter),
  curlec: () => import("./psp-adapters/curlec").then((m) => m.curlecAdapter),
};

/** Async provider resolution incl. lazy production adapters. Falls back to the
 *  sync registry (mock) when the module fails to load or is unregistered. */
export async function resolvePspProviderAsync(id: string | null | undefined): Promise<PspProvider> {
  const key = id ?? "mock";
  const loader = PSP_LAZY_ADAPTERS[key];
  if (loader) {
    try {
      return await loader();
    } catch {
      /* module-load failure → sync fallback below */
    }
  }
  return resolvePspProvider(key);
}

/** True when the provider id has a production adapter registered (lazy or
 *  sync) — used by gates to distinguish "real provider" from mock rails. */
export function hasProductionAdapter(id: string | null | undefined): boolean {
  const key = id ?? "mock";
  return Boolean(PSP_LAZY_ADAPTERS[key]);
}
