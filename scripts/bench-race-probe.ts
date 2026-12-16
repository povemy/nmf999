// bench-race-probe.ts — controlled simultaneous-duplicate checkout probe.
// Creates ONE pool session + cart line, then fires N concurrent checkout/create
// requests carrying the SAME Idempotency-Key against BASE, printing each
// response's status + body class. Diagnostic for BENCH-B1 (proof-per-change).
// @ts-nocheck
import { db } from "../src/lib/db";
import { createHash, randomBytes } from "node:crypto";
import { hashPassword } from "../src/lib/password";

const BASE = process.env.BASE ?? "http://127.0.0.1:3000";
const N = Number(process.env.N ?? 2);
const RUN_ID = `raceprobe-${Date.now().toString(36)}`;

const store = await db.store.findUnique({ where: { slug: "bytebazaar" }, select: { id: true, slug: true } });
const product = await db.product.create({
  data: { storeId: store.id, title: `[LT] probe ${RUN_ID}`, slug: `lt-probe-${RUN_ID}`, status: "active", priceMinor: 1000 },
});
const variant = await db.productVariant.create({
  data: { productId: product.id, name: "std", stock: 50, moq: 1, priceMinor: 1000, isActive: true },
});

// one shopper + one session
const raw = randomBytes(32).toString("hex");
const user = await db.shopperUser.create({
  data: { email: `lt-${RUN_ID}@lt.test`, passwordHash: hashPassword("LtBuyer123!"), fullName: "LT Probe", status: "active" },
});
await db.session.create({
  data: { token: createHash("sha256").update(raw).digest("hex"), userType: "shopper", userId: user.id, expiresAt: new Date(Date.now() + 3600_000) },
});
const cookie = `sm_session=${raw}`;

// add to cart once (checkout body is explicit anyway)
const cartRes = await fetch(`${BASE}/api/cart/items`, {
  method: "POST",
  headers: { "Content-Type": "application/json", cookie, Origin: BASE, "sec-fetch-site": "same-origin" },
  body: JSON.stringify({ variantId: variant.id, qty: 1 }),
});
console.log("cart add:", cartRes.status);

const idem = `lt-race-${RUN_ID}`;
const body = JSON.stringify({
  items: [{ variantId: variant.id, qty: 1 }],
  customer: { name: "LT Probe", email: user.email },
  shippingAddress: { line1: "1 LT Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur" },
  provider: "fpx_toyyibpay",
});

// fire N concurrent identical submissions
const results = await Promise.all(
  Array.from({ length: N }, (_, i) =>
    (async () => {
      const t = Date.now();
      const r = await fetch(`${BASE}/api/checkout/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie, "Idempotency-Key": idem, Origin: BASE, "sec-fetch-site": "same-origin" },
        body,
      });
      const text = (await r.text()).slice(0, 220);
      return { i, status: r.status, ms: Date.now() - t, body: text };
    })(),
  ),
);
for (const r of results.sort((a, b) => a.status - b.status)) {
  console.log(`  req#${r.i} -> ${r.status} in ${r.ms}ms  ${r.body.replace(/\s+/g, " ")}`);
}

// DB truth: how many orders exist for that idem?
const groups = await db.paymentGroup.count({ where: { idemKey: idem } });
const orders = await db.order.count({ where: { idemKey: { startsWith: `${idem}:` } } });
console.log(`DB truth: paymentGroups=${groups} orders=${orders}`);
await db.$disconnect();
process.exit(0);
