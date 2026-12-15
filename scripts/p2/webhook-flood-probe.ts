// ============================================================================
// p2/webhook-flood-probe.ts — Part 2 BEFORE/AFTER probe for P2-CHG-C2
// (webhook-processing admission control).
// ----------------------------------------------------------------------------
// Creates N payment groups through the real checkout API (mock Curlec rail),
// mints a captured payment for each in the provider test world via the
// dev provider-simulator, then fires N CONCURRENT first-time
// payment.succeeded webhook deliveries (native x-razorpay-signature scheme).
// Each accepted delivery runs the FULL processor: Serializable claim tx +
// T1 ledger posting + wallet/ledger updates.
//
// Records: statuses, error codes, wall time, per-request latency, and DB-side
// confirmation (paymentGroup claimed count, T1 journal count).
// Usage: bun scripts/p2/webhook-flood-probe.ts [N=10] [phase]
// ============================================================================
import { PrismaClient } from "@prisma/client";
import { createHmac } from "node:crypto";
import { writeFileSync, mkdirSync } from "node:fs";

const BASE = process.env.P2_BASE ?? "http://127.0.0.1:3000";
const N = Number(process.argv[2] ?? 10);
const PHASE = process.argv[3] ?? "before";
const CURLEC_TEST_SECRET = process.env.CURLEC_WEBHOOK_SECRET ?? "curlec_test_webhook_secret_demo";
const db = new PrismaClient({ log: [] });

type Json = { data?: Record<string, unknown>; error?: { code?: string; message?: string } };
const errCode = (j: Json) => j.error?.code ?? "";

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: BASE, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  let json: Json = {};
  try { json = (await res.json()) as Json; } catch { /* empty */ }
  return { status: res.status, json };
}

function curlecEvent(paymentId: string, orderId: string, amountMinor: number): { rawBody: string; signature: string } {
  const body = {
    event: "payment.captured",
    created_at: Math.floor(Date.now() / 1000) - 1,
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount: amountMinor, currency: "MYR", status: "captured", method: "fpx", created_at: Math.floor(Date.now() / 1000) - 1 } } },
  };
  const rawBody = JSON.stringify(body);
  const signature = createHmac("sha256", CURLEC_TEST_SECRET).update(rawBody, "utf8").digest("hex");
  return { rawBody, signature };
}

async function main() {
  const out: Record<string, unknown> = { capturedAt: new Date().toISOString(), phase: PHASE, providerWebhook: "/api/webhooks/payments/curlec" };

  // --- fixture: variant + shopper login ---
  const variant = await db.productVariant.findFirst({
    where: { product: { store: { slug: "bytebazaar" }, status: "active" }, isActive: true },
    orderBy: { priceMinor: "asc" },
    select: { id: true, stock: true, priceMinor: true },
  });
  if (!variant) throw new Error("no variant");
  const originalStock = variant.stock;
  await db.productVariant.update({ where: { id: variant.id }, data: { stock: 100, moq: 1 } });
  const login = await fetch(`${BASE}/api/auth/shopper/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: BASE },
    body: JSON.stringify({ email: "qa.shopper@nomofee.test", password: "Shopper123!" }),
  });
  const cookie = (login.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (login.status !== 200 || !cookie) throw new Error("login failed");

  // --- create N groups sequentially (keeps the flood phase pure-concurrent) ---
  const groups: { ref: string; providerOrderRef: string; totalMinor: number }[] = [];
  for (let i = 0; i < N; i++) {
    const idem = `p2flood-${PHASE}-${Date.now().toString(36)}-${i}`;
    const res = await post("/api/checkout/create", {
      items: [{ variantId: variant.id, qty: 1 }],
      customer: { name: "QA Shopper", email: "qa.shopper@nomofee.test" },
      shippingAddress: { line1: "1 Test Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur", country: "MY", phone: "0100000000" },
      provider: "fpx_curlec",
    }, { cookie, "Idempotency-Key": idem });
    if (res.status >= 400) throw new Error(`checkout ${i} failed: ${res.status} ${errCode(res.json)}`);
    const ref = String((res.json.data as { paymentRef?: string } | undefined)?.paymentRef ?? "");
    const g = await db.paymentGroup.findUnique({ where: { ref }, select: { providerOrderRef: true, totalMinor: true } });
    if (!g?.providerOrderRef) throw new Error(`group ${ref} missing providerOrderRef`);
    groups.push({ ref, providerOrderRef: g.providerOrderRef, totalMinor: g.totalMinor });
  }
  out.groupsCreated = N;

  // --- mint captured payments in the provider test world (sequentially) ---
  const payments: { ref: string; providerOrderRef: string; totalMinor: number; paymentId: string }[] = [];
  for (const g of groups) {
    const sim = await post("/api/dev/provider-simulator", { action: "curlec.capture", providerOrderRef: g.providerOrderRef, amountMinor: g.totalMinor });
    if (sim.status >= 400) throw new Error(`sim failed: ${sim.status} ${errCode(sim.json)}`);
    const paymentId = String((sim.json.data as { paymentId?: string } | undefined)?.paymentId ?? "");
    if (!paymentId) throw new Error("sim returned no paymentId");
    payments.push({ ...g, paymentId });
  }
  out.paymentsMinted = N;

  // --- THE FLOOD: N concurrent first-time webhook deliveries ---
  const t0 = performance.now();
  const latencies: number[] = [];
  const results = await Promise.all(
    payments.map((p) => {
      const s = performance.now();
      const { rawBody, signature } = curlecEvent(p.paymentId, p.providerOrderRef, p.totalMinor);
      return post("/api/webhooks/payments/curlec", rawBody, { "x-razorpay-signature": signature }).then((r) => {
        latencies.push(Math.round(performance.now() - s));
        return { status: r.status, code: r.status >= 400 ? errCode(r.json) : "" };
      });
    }),
  );
  const wallMs = Math.round(performance.now() - t0);
  latencies.sort((a, b) => a - b);

  // --- DB-side ground truth ---
  const claimed = await db.paymentGroup.count({ where: { ref: { in: groups.map((g) => g.ref) }, status: "succeeded" } });
  const t1Count = await db.ledgerTransaction.count({ where: { dedupKey: { startsWith: "order_paid:order:" } } });
  const groupIds = await db.paymentGroup.findMany({ where: { ref: { in: groups.map((g) => g.ref) } }, select: { id: true } });
  const orders = await db.order.findMany({ where: { paymentGroupId: { in: groupIds.map((g) => g.id) } }, select: { id: true, status: true } });
  const paidOrders = orders.filter((o) => o.status === "paid" || o.status === "processing").length;

  out.flood = {
    concurrency: N,
    wallMs,
    statusCounts: results.reduce<Record<number, number>>((acc, r) => ((acc[r.status] = (acc[r.status] ?? 0) + 1), acc), {}),
    errorCodes: results.map((r) => r.code).filter(Boolean),
    latencyMs: { min: latencies[0], p50: latencies[Math.floor(latencies.length / 2)], max: latencies[latencies.length - 1] },
  };
  out.groundTruth = { groupsClaimedSucceeded: claimed, paidOrders, note: "expected: all N claimed, all N paid (failures = admission/pool contention pathology)" };

  console.log(`flood: wall=${wallMs}ms statuses=${JSON.stringify(out.flood.statusCounts)} codes=${out.flood.errorCodes?.join("|") || "-"}`);
  console.log(`ground: claimed=${claimed}/${N} paidOrders=${paidOrders}/${N}`);

  // --- cleanup: mark the (pending) groups expired for the sweep; paid orders
  // remain as legitimate demo state (same posture as the smoke suite). ---
  const pendingRefs = groups.filter((g) => !payments.find((p) => p.ref === g.ref) || true).map((g) => g.ref);
  void pendingRefs;
  await db.productVariant.update({ where: { id: variant.id }, data: { stock: originalStock } });

  mkdirSync("performance/p2", { recursive: true });
  writeFileSync(`performance/p2/webhook-flood-${PHASE}.json`, JSON.stringify(out, null, 2));
  console.log(`written: performance/p2/webhook-flood-${PHASE}.json`);
  await db.$disconnect();
}

await main();
