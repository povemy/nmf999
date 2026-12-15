import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { db } from "@/lib/db";
import { publicCache } from "@/lib/public-cache";
import type { SfAppConfigData } from "@/lib/types/api-contract";

// GET /api/sf/app-config — PUBLIC lightweight platform chrome config for the
// shopper web app. Currently exposes the global footer visibility
// (Setting ui.footer_visible, default ON when absent/unparseable).
// Response shape: { data: { footerVisible: boolean } }
//
// Perf fix (browser-audit, app-config): this is fetched on EVERY app load and
// previously cost one uncached DB Setting read per request. The read now rides
// the project's publicCache (60 s TTL — the same pattern market/home uses):
// the payload is public, per-request-identical chrome config with no
// cookie/session/auth read anywhere (public-cache policy compliant). There is
// no entity tag for platform-chrome settings (the tag vocabulary covers
// product/store/market/review/campaign entities), so the TTL is the sole
// staleness bound — an admin footer toggle lands within 60 s worst case, the
// same safety-net policy the public-cache module documents.
const loadAppConfig = publicCache(
  async () => {
    let footerVisible = true;
    try {
      const row = await db.setting.findUnique({ where: { key: "ui.footer_visible" } });
      if (row) {
        const parsed = JSON.parse(row.valueJson) as unknown;
        if (typeof parsed === "boolean") footerVisible = parsed;
      }
    } catch {
      /* missing table/connection at boot — default stays ON (cached for at
         most one 60 s window; boot gaps are seconds, not minutes) */
    }
    return { footerVisible };
  },
  ["sf-app-config"],
  { ttl: 60, tags: [] }
);

export const GET = handle(async (_req: NextRequest) => {
  const { footerVisible } = await loadAppConfig();
  const payload: SfAppConfigData = { footerVisible };
  // Public config only (footer/social chrome — verified: nothing
  // auth-dependent in the payload) → let the BROWSER cache it too, so
  // re-entries skip the server round-trip entirely. 30 s + 30 s
  // stale-while-revalidate stays within the 60 s server TTL: the browser can
  // never hold data staler than the server cache itself would have served.
  // PART 2 / P2-CHG-A3: s-maxage=60 added — authorises a future shared/edge
  //  cache up to the SAME 60 s TTL the process cache already serves.
  return ok(payload, {
    headers: { "Cache-Control": "public, max-age=30, s-maxage=60, stale-while-revalidate=30" },
  });
});
