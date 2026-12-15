// ============================================================================
// p2/checkout-coupon-probe.ts — Part 2 BEFORE/AFTER probe for P2-CHG-C
// (admission budgets) and P2-CHG-D1 (coupon redemption race).
// ----------------------------------------------------------------------------
// PHASE A — checkout capacity waves: C=8 and C=16 concurrent /api/checkout/
//   creates (distinct Idempotency-Keys, one buyer account, mock Curlec rail).
//   Records admitted/queued/shed outcomes, statuses and wall time. The
//   C=16 wave intentionally exceeds the current MAX_INFLIGHT (8) to exercise
//   the gate's queue and shed paths.
// PHASE B — coupon race: a store coupon with maxRedemptions=3 (no per-customer
//   limit) is redeemed by 8 CONCURRENT checkout creates. Records the actual
//   redemption count + final timesUsed — the race is demonstrated when the
//   total exceeds maxRedemptions.
//
// Cleanup: created payment groups get expiresAt=now-60s so the running
// expiry sweep cancels/restocks them (the designed release path); the variant's
// stock is restored; the probe coupon + its redemptions are deleted.
// Usage: bun scripts/p2/checkout-coupon-probe.ts [phase]
// ============================================================================
import { PrismaClient } from "@prisma/client";
import { createHmac } from "node:crypto";

const BASE = process.env.P2_BASE ?? "http://127.0.0.1:3000";
const PHASE = process.argv[2] ?? "before";
const STORE_SLUG = "bytebazaar";
const db = new PrismaClient({ log: [] });

type Json = { data?: Record<string, unknown>; error?: { code?: string; message?: string } };
const errCode = (j: Json) => j.error?.code ?? "";

async function api(method: string, path: string, opts: { cookie?: string; idemKey?: string; body?: unknown } = {}): Promise<{ status: number; json: Json; ms: number }> {
  const headers: Record<string, string> = { "Content-Type": "application/json", origin: BASE };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.idemKey) headers["Idempotency-Key"] = opts.idemKey;
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  let json: Json = {};
  try { json = (await res.json()) as Json; } catch { /* empty */ }
  return { status: res.status, json, ms: Math.round(performance.now() - t0) };
}

async function loginShopper(): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/shopper/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: BASE },
    body: JSON.stringify({ email: "qa.shopper@nomofee.test", password: "Shopper123!" }),
  });
  const cookie = (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (res.status !== 200 || !cookie) throw new Error(`shopper login failed: ${res.status}`);
  return cookie;
}

const ADDRESS = { line1: "1 Test Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur", country: "MY", phone: "0100000000" };
const CUSTOMER = { name: "QA Shopper", email: "qa.shopper@nomofee.test" };

async function createCheckout(cookie: string, variantId: string, idemKey: string, couponCode?: string): Promise<{ status: number; json: Json; ms: number }> {
  return api("POST", "/api/checkout/create", {
    cookie,
    idemKey,
    body: {
      items: [{ variantId, qty: 1 }],
      customer: CUSTOMER,
      shippingAddress: ADDRESS,
      provider: "fpx_curlec",
      ...(couponCode ? { couponCode } : {}),
    },
  });
}

async function main() {
  const out: Record<string, unknown> = { capturedAt: new Date().toISOString(), phase: PHASE };

  // --- fixture ---
  const variant = await db.productVariant.findFirst({
    where: { product: { store: { slug: STORE_SLUG }, status: "active" }, isActive: true },
    orderBy: { priceMinor: "asc" },
    select: { id: true, stock: true, priceMinor: true, product: { select: { title: true } } },
  });
  if (!variant) throw new Error("no active variant found");
  const originalStock = variant.stock;
  await db.productVariant.update({ where: { id: variant.id }, data: { stock: 100, moq: 1 } });
  const store = await db.store.findUnique({ where: { slug: STORE_SLUG }, select: { id: true } });
  const cookie = await loginShopper();
  const createdGroups: string[] = [];
  out.fixture = { variantId: variant.id, title: variant.product.title, priceMinor: variant.priceMinor, originalStock };

  // ---- PHASE A: checkout capacity waves ----
  for (const [label, C] of [["waveC8", 8], ["waveC16", 16]] as const) {
    const t0 = performance.now();
    const run = `p2-${PHASE}-${label}-${Date.now().toString(36)}`;
    const results = await Promise.all(
      Array.from({ length: C }, (_, i) => createCheckout(cookie, variant.id, `${run}-${i}`)),
    );
    const wallMs = Math.round(performance.now() - t0);
    const statuses = results.map((r) => r.status);
    const codes = results.map((r) => (r.status >= 400 ? errCode(r.json) : "")).filter(Boolean);
    const lat = results.map((r) => r.ms).sort((a, b) => a - b);
    const refs = results.filter((r) => r.status < 400).map((r) => String((r.json.data as { paymentRef?: string } | undefined)?.paymentRef ?? ""));
    createdGroups.push(...refs.filter(Boolean));
    (out as Record<string, unknown>)[label] = {
      concurrency: C,
      wallMs,
      statusCounts: statuses.reduce<Record<number, number>>((acc, s) => ((acc[s] = (acc[s] ?? 0) + 1), acc), {}),
      errorCodes: codes,
      latencyMs: { min: lat[0], p50: lat[Math.floor(lat.length / 2)], max: lat[lat.length - 1] },
      successes: statuses.filter((s) => s < 400).length,
    };
    console.log(`${label}: ${statuses.join(",")} wall=${wallMs}ms codes=${codes.join("|") || "-"}`);
    await new Promise((r) => setTimeout(r, 1500)); // let the gate drain between waves
  }

  // ---- PHASE B: coupon redemption race ----
  const code = `P2RACE${Date.now().toString(36).toUpperCase().slice(-8)}`.slice(0, 24);
  // perCustomerLimit=99 isolates the GLOBAL maxRedemptions race (the same
  // account's 8 concurrent attempts all pass the per-customer pre-check, so
  // only the unguarded global limit can be oversubscribed).
  const coupon = await db.coupon.create({
    data: {
      code,
      scope: "store",
      store: { connect: { id: store!.id } },
      type: "percent",
      percent: 10,
      minSpendMinor: 0,
      maxRedemptions: 3,
      perCustomerLimit: 99,
      isActive: true,
      timesUsed: 0,
    },
  });
  const run = `p2-${PHASE}-coupon-${Date.now().toString(36)}`;
  const t0 = performance.now();
  const raceResults = await Promise.all(Array.from({ length: 8 }, (_, i) => createCheckout(cookie, variant.id, `${run}-${i}`, code)));
  const raceWallMs = Math.round(performance.now() - t0);
  const redemptionCount = await db.couponRedemption.count({ where: { couponId: coupon.id } });
  const afterCoupon = await db.coupon.findUnique({ where: { id: coupon.id } });
  out.couponRace = {
    code,
    maxRedemptions: 3,
    perCustomerLimit: 99, // isolates the global-limit race
    concurrentAttempts: 8,
    wallMs: raceWallMs,
    statusCounts: raceResults.reduce<Record<number, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {}),
    errorCodes: raceResults.map((r) => (r.status >= 400 ? errCode(r.json) : "")).filter(Boolean),
    actualRedemptions: redemptionCount,
    finalTimesUsed: afterCoupon?.timesUsed ?? -1,
    oversold: redemptionCount > 3,
  };
  console.log(`couponRace: redemptions=${redemptionCount}/3 timesUsed=${afterCoupon?.timesUsed} oversold=${redemptionCount > 3}`);
  const raceRefs = raceResults.filter((r) => r.status < 400).map((r) => String((r.json.data as { paymentRef?: string } | undefined)?.paymentRef ?? ""));
  createdGroups.push(...raceRefs.filter(Boolean));

  // ---- cleanup ----
  if (createdGroups.length > 0) {
    const { count } = await db.paymentGroup.updateMany({
      where: { ref: { in: createdGroups } },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    out.cleanup = { groupsMarkedExpired: count, note: "running expiry sweep cancels/restocks asynchronously" };
  }
  await db.couponRedemption.deleteMany({ where: { couponId: coupon.id } });
  await db.coupon.delete({ where: { id: coupon.id } });
  await db.productVariant.update({ where: { id: variant.id }, data: { stock: originalStock } });

  const { writeFileSync, mkdirSync } = await import("node:fs");
  mkdirSync("performance/p2", { recursive: true });
  writeFileSync(`performance/p2/checkout-coupon-${PHASE}.json`, JSON.stringify(out, null, 2));
  console.log(`\nwritten: performance/p2/checkout-coupon-${PHASE}.json`);
  await db.$disconnect();
}

await main();
