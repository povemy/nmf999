// TEST 6 — CATALOGUE AND DATABASE PRESSURE (read-only browsing intensity).
// ----------------------------------------------------------------------------
// Concentrates traffic where the benchmark doc's TEST 6 wants it: product
// listings (pagination depth 1–5, sizes 12/24), search (suggest + results +
// related), CATEGORY + onSale + sort FILTER combinations, product detail
// pages, and shop fronts — NO cart, NO checkout: this isolates the catalogue
// read path so its saturation can be attributed separately from the
// transactional path. Category slugs are the LIVE catalogue's real slugs
// (verified in DB: electronics, fashion, home-living, beauty, …).
// Env knobs: RATE (page-view journeys/s, default 3), DURATION (default 3m).
import { guardSetup } from "../helpers/guard.js";
import { loadFixtures } from "../helpers/fixtures.js";

// Init stage — k6 `open()` is only legal in the global scope.
const FIXTURES = loadFixtures();
import http from "k6/http";
import { sleep } from "k6";
import { thresholdsFor } from "../thresholds/thresholds.js";
import {
  homeLatency, browseLatency, pdpLatency, searchLatency, storeLatency,
} from "../helpers/metrics.js";
import { thinkTime } from "../data/funnel-weights.js";

const BASE = (__ENV.BASE ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const RATE = Number(__ENV.RATE ?? 3);
const DURATION = __ENV.DURATION ?? "3m";

const CATEGORIES = ["electronics", "fashion", "home-living", "beauty", "sports-outdoors", "home-living-kitchen", "fashion-women", "electronics-audio"];
const SEARCHES = ["serum", "mug", "backpack", "cushion", "speaker", "sambal", "spf", "earbuds", "vitamin c", "linen", "ceramic", "carbon"];
const SORTS = ["newest", "relevance", "price_asc", "price_desc"];
const STORES = ["bytebazaar", "lumina-living", "glow-theory", "warung-satu", "trailkit-outdoors"];

export let options = {
  scenarios: {
    catalogue: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 30,
      maxVUs: 200,
    },
  },
  thresholds: thresholdsFor(),
};

export function setup() {
  const guard = guardSetup();
  return { guard, fx: FIXTURES };
}

// One browsing session = 3–6 catalogue page views (think times between).
export default function (data) {
  const catalog = (globalThis.__benchCat = globalThis.__benchCat || {});
  const views = 3 + Math.floor(Math.random() * 4);
  for (let i = 0; i < views; i++) {
    const pick = Math.random();
    if (pick < 0.30) {
      // listings with pagination depth + size variation
      const page = 1 + Math.floor(Math.random() * 5);
      const size = [12, 24, 24][Math.floor(Math.random() * 3)];
      const t = Date.now();
      http.get(`${BASE}/api/market/products?page=${page}&size=${size}`, { tags: { name: "market_products" } });
      browseLatency.add(Date.now() - t);
    } else if (pick < 0.55) {
      // search: suggest + filtered results with sort/category/onSale filters
      const q = SEARCHES[Math.floor(Math.random() * SEARCHES.length)];
      http.get(`${BASE}/api/market/search/suggest?q=${encodeURIComponent(q)}`, { tags: { name: "search_suggest" } });
      const cat = CATEGORIES[Math.floor(Math.random() * CATEGORIES.length)];
      const sort = SORTS[Math.floor(Math.random() * SORTS.length)];
      const onSale = Math.random() < 0.3 ? "&onSale=1" : "";
      const t = Date.now();
      http.get(`${BASE}/api/market/products?search=${encodeURIComponent(q)}&category=${cat}&sort=${sort}&size=12${onSale}`, { tags: { name: "search_results" } });
      searchLatency.add(Date.now() - t);
    } else if (pick < 0.70) {
      // shop front + its product listing
      const st = STORES[Math.floor(Math.random() * STORES.length)];
      const t = Date.now();
      http.get(`${BASE}/api/sf/${st}`, { tags: { name: "store_front" } });
      http.get(`${BASE}/api/sf/${st}/products?size=12`, { tags: { name: "store_products" } });
      storeLatency.add(Date.now() - t);
    } else if (pick < 0.85) {
      // related-search variant (the related rail)
      const q = SEARCHES[Math.floor(Math.random() * SEARCHES.length)];
      const t = Date.now();
      http.get(`${BASE}/api/market/search/related?q=${encodeURIComponent(q)}`, { tags: { name: "search_related" } });
      searchLatency.add(Date.now() - t);
    } else {
      // PDP over the live catalogue rotation (falls back to home browse data)
      const pool = catalog.slugs ?? (catalog.slugs = data.fx.slugRotation.slice());
      if (pool.length) {
        const [storeSlug, productSlug] = pool[Math.floor(Math.random() * pool.length)].split("|");
        const t = Date.now();
        http.get(`${BASE}/api/sf/${storeSlug}/products/${productSlug}`, { tags: { name: "pdp" } });
        pdpLatency.add(Date.now() - t);
      } else {
        const t = Date.now();
        http.get(`${BASE}/api/market/home`, { tags: { name: "market_home" } });
        homeLatency.add(Date.now() - t);
      }
    }
    sleep(thinkTime({ min: 0.5, modal: 1.5, max: 3.0 }));
  }
}
