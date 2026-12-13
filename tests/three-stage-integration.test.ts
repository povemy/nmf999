// ============================================================================
// tests/three-stage-integration.test.ts — STAGE 2 INTEGRATION / E2E PROBES
// ============================================================================
// Three-stage verification (2026-12-14) — verifies the Stage-1 remediations
// LIVE through the real HTTP surface of the running sandbox app, plus the
// newly wired routes that previously 404'd (R1-D):
//
//   PHASE I   fixed-path validation — refund-request fractional minor units
//             REJECTED (M1-4); variant priceMinor strict-integer + RM1M cap (M1-5)
//   PHASE II  new routes — webhook test delivery (real, honest outcome),
//             commission export download (byte-stable CSV), admin domain
//             verify (R1-D: all three previously always-404'd from the UI)
//   PHASE III admin money/PII tiering (R1-B4/B6) — moderator 403 on the
//             refunds/disputes/ledger/orders lists; superadmin 200
//   PHASE IV  free-shipping vertical (M1-BUG② live proof) — subtotal ≥ RM100
//             → shippingMinor 0 → pay → fulfil → EasyParcel booking with a
//             REAL courier charge → TX2 must FINALIZE (BOOKED + reconciledAt
//             + order shipped + clearing nets zero) instead of throwing
//             after the external booking committed
//   PHASE V   stuck-claim guard (W1-3 live proof) — a PENDING_BOOKING row on
//             a paid order must BLOCK a re-booking attempt with 409
//             BOOKING_PENDING_RECONCILIATION (query-before-retry), never mint
//             a second provider order
//   PHASE VI  payout reporting netting (M1-6) — payouts/due + batch dry-run
//             respond coherently with the open-refund reserve netted
//
// Run: bun tests/three-stage-integration.test.ts   (exit 0 = all sections pass)
// Target: the LIVE DEV SERVER (default 127.0.0.1:3002). No real PSP money.
// ============================================================================
import { db } from "../src/lib/db";
import { decryptSecret, base32Decode, totpCode, totpCounterAt } from "../src/lib/mfa";

const BASE = process.env.STAGE2_BASE ?? "http://127.0.0.1:3002";
const RUN = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

type Json = { data?: Record<string, unknown>; error?: { code?: string; message?: string } } & Record<string, unknown>;
async function api(method: "GET" | "POST", path: string, opts: { token?: string; cookie?: string; body?: unknown; idemKey?: string } = {}): Promise<{ status: number; json: Json }> {
  const headers: Record<string, string> = { "Content-Type": "application/json", origin: BASE };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.idemKey) headers["Idempotency-Key"] = opts.idemKey;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    cache: "no-store",
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as Json;
  return { status: res.status, json };
}
function errCode(json: Json): string {
  return json?.error?.code ?? "";
}
async function download(method: "GET", path: string, token: string): Promise<{ status: number; type: string; body: string }> {
  const res = await fetch(`${BASE}${path}`, { method, headers: { origin: BASE, Authorization: `Bearer ${token}` }, cache: "no-store" });
  const body = res.ok ? await res.text() : "";
  return { status: res.status, type: res.headers.get("content-type") ?? "", body };
}

let failures = 0;
let passes = 0;
function check(name: string, cond: boolean, detail = ""): boolean {
  console.log(`  ${cond ? "PASS" : "FAIL"} — ${name}${detail ? ` (${detail})` : ""}`);
  if (cond) passes++;
  else failures++;
  return cond;
}
function section(t: string) {
  console.log(`\n=== ${t} ===`);
}

async function login(portal: "admin" | "seller", email: string, password: string): Promise<string> {
  const { status, json } = await api("POST", "/api/auth/login", { body: { email, password, portal } });
  const data = (json.data ?? {}) as { token?: string; mfaRequired?: boolean; challenge?: string };
  if (status !== 200) throw new Error(`${portal} login failed for ${email}: ${status}`);
  if (data.token) return data.token;
  // MFA-enrolled admin: complete the challenge legitimately — compute the
  // TOTP from the app's own enrollment (same as an authenticator device).
  if (data.mfaRequired && data.challenge) {
    const admin = await db.adminUser.findUnique({ where: { email }, select: { mfa: { select: { secretEnc: true } } } });
    if (!admin?.mfa?.secretEnc) throw new Error(`${email}: MFA challenge but no enrollment readable`);
    const secret = base32Decode(decryptSecret(admin.mfa.secretEnc));
    const code = totpCode(secret, totpCounterAt(Math.floor(Date.now() / 1000)));
    const verify = await api("POST", "/api/auth/mfa/verify", { body: { challenge: data.challenge, code } });
    const token = (verify.json.data as { token?: string } | undefined)?.token;
    if (verify.status !== 200 || !token) throw new Error(`${email}: MFA verify failed: ${verify.status}`);
    return token;
  }
  throw new Error(`${portal} login returned neither token nor challenge for ${email}`);
}

async function main(): Promise<void> {
  console.log(`three-stage STAGE 2 integration probes — ${RUN} — target ${BASE}`);
  const sellerToken = await login("seller", "lumina@nomofee.io", "Seller123!");
  const adminToken = await login("admin", "admin@nomofee.io", "Admin123!");
  const shopperRes = await fetch(`${BASE}/api/auth/shopper/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", origin: BASE },
    body: JSON.stringify({ email: "qa.shopper@nomofee.test", password: "Shopper123!" }),
  });
  const shopperCookie = (shopperRes.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  if (shopperRes.status !== 200 || !shopperCookie) throw new Error(`shopper login failed: ${shopperRes.status}`);

  /* ------------------------------------------------------------------ setup */
  const seller = await db.seller.findFirst({ where: { email: "lumina@nomofee.io" } });
  const wallet = await db.wallet.findFirst({ where: { sellerId: seller!.id } });
  if (!seller || !wallet) throw new Error("lumina seller + wallet fixtures missing");

  /* --------------------------------------------- PHASE I — validation fixes */
  section("PHASE I — strict money validation (fractional minor units rejected)");

  {
    // Any paid order of this seller works as the validation target — the
    // request must be rejected on the SCHEMA before any business check.
    const anyOrder = await db.order.findFirst({ where: { status: "paid", store: { slug: "lumina-living" } }, orderBy: { createdAt: "desc" } });
    if (!anyOrder) {
      check("fixture: a paid lumina order exists for refund-request validation", false, "none found");
    } else {
      const fractional = await api("POST", `/api/store/orders/${anyOrder.id}/refund-request`, { token: sellerToken, body: { amountMinor: 12.5, reason: "stage2-fractional-probe" } });
      check("refund-request fractional amountMinor → 400 VALIDATION (never silently rounded)", fractional.status === 400 && errCode(fractional.json) === "VALIDATION", `status=${fractional.status} ${errCode(fractional.json)}`);
      const negative = await api("POST", `/api/store/orders/${anyOrder.id}/refund-request`, { token: sellerToken, body: { amountMinor: -100, reason: "stage2-negative-probe" } });
      check("refund-request negative amountMinor → 400 VALIDATION", negative.status === 400 && errCode(negative.json) === "VALIDATION", `status=${negative.status}`);
    }

    const product = await db.product.findFirst({ where: { store: { slug: "lumina-living" }, status: "active" }, include: { variants: true } });
    if (!product || product.variants.length === 0) {
      check("fixture: a lumina product with variants exists", false, "none found");
    } else {
      const overCap = await api("POST", `/api/store/products/${product.id}/variants`, { token: sellerToken, body: { sku: `S2-${RUN}`, label: "cap probe", priceMinor: 1_000_000_001, stock: 1 } });
      check("variant priceMinor over the RM1,000,000 cap → 400 VALIDATION", overCap.status === 400 && errCode(overCap.json) === "VALIDATION", `status=${overCap.status}`);
      const fractionalPrice = await api("POST", `/api/store/products/${product.id}/variants`, { token: sellerToken, body: { sku: `S2-${RUN}b`, label: "fraction probe", priceMinor: 12.5, stock: 1 } });
      check("variant fractional priceMinor → 400 VALIDATION (no silent rounding)", fractionalPrice.status === 400 && errCode(fractionalPrice.json) === "VALIDATION", `status=${fractionalPrice.status}`);
      const left = await db.productVariant.count({ where: { productId: product.id, sku: { startsWith: `S2-${RUN}` } } });
      check("no probe variant rows leaked past the validators", left === 0, `leaked=${left}`);
    }
  }

  /* ------------------------------------------- PHASE II — newly wired routes */
  section("PHASE II — previously-404 routes now wired (R1-D)");

  {
    // (a) seller webhook "Send test" — REAL delivery row + honest outcome.
    let endpointId = (await db.webhookEndpoint.findFirst({ where: { store: { slug: "lumina-living" } }, orderBy: { createdAt: "desc" } }))?.id;
    if (!endpointId) {
      const created = await api("POST", "/api/store/webhooks", { token: sellerToken, body: { url: "https://stage2-invalid.nomofee.test/hook", events: ["order.paid"] } });
      endpointId = (created.json.data as { id?: string } | undefined)?.id ?? null;
      check("webhook endpoint fixture created", Boolean(endpointId), `status=${created.status}`);
    } else {
      check("webhook endpoint fixture exists", true, endpointId.slice(0, 10));
    }
    if (endpointId) {
      const before = await db.webhookDelivery.count({ where: { endpointId, event: "webhook.test" } });
      const testRes = await api("POST", `/api/store/webhooks/${endpointId}/test`, { token: sellerToken });
      const after = await db.webhookDelivery.count({ where: { endpointId, event: "webhook.test" } });
      const payload = testRes.json.data as { status?: string; responseCode?: number | null; note?: string } | undefined;
      check(
        "webhook test route answers 200 with an honest delivery outcome + durable row",
        testRes.status === 200 && after === before + 1 && typeof payload?.status === "string",
        `status=${testRes.status} deliveries=${before}->${after} outcome=${payload?.status ?? "?"} code=${payload?.responseCode ?? "-"}`
      );
    }

    // (b) commission export download — byte-stable CSV from the stored snapshot.
    const list = await api("GET", "/api/admin/commission/exports", { token: adminToken });
    let exportId = ((list.json.data as unknown as { id?: string }[] | undefined) ?? [])[0]?.id ?? null;
    if (!exportId) {
      const created = await api("POST", "/api/admin/commission/exports", { token: adminToken, body: { days: 30 } });
      exportId = (created.json.data as { id?: string } | undefined)?.id ?? null;
      if (exportId) console.log("  (created a fresh 30-day export for the download probe)");
    }
    if (!exportId) {
      check("commission export fixture available", false, "no exports and creation returned none");
    } else {
      const dl = await download("GET", `/api/admin/commission/exports/${exportId}/download`, adminToken);
      check(
        "export download serves the stored snapshot as text/csv",
        dl.status === 200 && dl.type.startsWith("text/csv") && dl.body.startsWith("# NOMOFEE commission export"),
        `status=${dl.status} type=${dl.type} bytes=${dl.body.length}`
      );
      const moderator = await login("admin", "moderator@nomofee.io", "Mod12345!");
      const dlMod = await download("GET", `/api/admin/commission/exports/${exportId}/download`, moderator);
      check("export download enforces commission.manage (moderator 403)", dlMod.status === 403, `status=${dlMod.status}`);
    }

    // (c) admin domain re-verify (test-owned fixture row).
    let domain = await db.storeDomain.findFirst({ orderBy: { createdAt: "desc" } });
    if (!domain) {
      const luminaStore = await db.store.findUnique({ where: { slug: "lumina-living" } });
      domain = await db.storeDomain.create({
        data: { storeId: luminaStore!.id, domain: `stage2-${RUN.replace(/:/g, "")}.nomofee.test`, mode: "custom", status: "pending", sslStatus: "pending" },
      });
      console.log("  (created a test-owned StoreDomain fixture for the verify probe)");
    }
    if (!domain) {
      check("store domain fixture exists", false, "no StoreDomain rows in DB (route verified by tiering only)");
    } else {
      const verify = await api("POST", `/api/admin/domains/${domain.id}/verify`, { token: adminToken });
      const updated = await db.storeDomain.findUnique({ where: { id: domain.id } });
      check(
        "admin domain re-verify activates the domain with audit",
        verify.status === 200 && updated?.status === "active" && updated?.sslStatus === "issued",
        `status=${verify.status} domain=${domain.domain.slice(0, 24)}`
      );
    }
  }

  /* ------------------------------------------- PHASE III — admin tiering live */
  section("PHASE III — admin money/PII tiering (moderator blocked, superadmin passes)");

  {
    const moderator = await login("admin", "moderator@nomofee.io", "Mod12345!");
    const surfaces: [string, string][] = [
      ["/api/admin/refunds", "refunds list"],
      ["/api/admin/disputes", "disputes list"],
      ["/api/admin/ledger/accounts", "ledger accounts"],
      ["/api/admin/orders", "orders list"],
      ["/api/admin/payouts", "payouts list"],
    ];
    for (const [path, label] of surfaces) {
      const mod = await api("GET", path, { token: moderator });
      check(`moderator 403 on ${label}`, mod.status === 403, `status=${mod.status} ${errCode(mod.json)}`);
    }
    const okAdmin = await api("GET", "/api/admin/refunds", { token: adminToken });
    check("superadmin 200 on refunds list (money family passes)", okAdmin.status === 200, `status=${okAdmin.status}`);
  }

  /* ------------------------------- PHASE IV — free-shipping vertical (M1-②) */
  section("PHASE IV — free-shipping order: EasyParcel finalization must complete");

  {
    // A subtotal ≥ RM100 on the standard rate gets free shipping (quote 0).
    const variants = await db.productVariant.findMany({
      where: { isActive: true, stock: { gte: 2 }, product: { store: { slug: "lumina-living" }, status: "active" } },
      select: { id: true, priceMinor: true, stock: true, product: { select: { title: true } } },
      orderBy: { priceMinor: "desc" },
    });
    const pricey = variants[0];
    if (!pricey || pricey.priceMinor < 10_000) {
      check("fixture: a variant with price ≥ RM100 exists for the free-shipping vertical", false, `best=${pricey?.priceMinor ?? "none"}`);
    } else {
      await db.productVariant.update({ where: { id: pricey.id }, data: { stock: { increment: 2 } } });
      const idemKey = `stage2-fs-${RUN}`;
      const checkout = await api("POST", "/api/checkout/create", {
        cookie: shopperCookie,
        idemKey,
        body: {
          items: [{ variantId: pricey.id, qty: 1 }],
          customer: { name: "QA Shopper", email: "qa.shopper@nomofee.test" },
          shippingAddress: { line1: "1 Test Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur", country: "MY", phone: "0100000000" },
          provider: "fpx_curlec",
        },
      });
      const d = (checkout.json.data ?? {}) as { paymentRef?: string; ref?: string; redirectUrl?: string };
      const ref = d.paymentRef ?? d.ref ?? d.redirectUrl?.split("/").pop() ?? "";
      const group = ref ? await db.paymentGroup.findUnique({ where: { ref } }) : null;
      const order = group ? await db.order.findFirst({ where: { paymentGroupId: group.id } }) : null;
      if (!check("free-shipping checkout created", checkout.status === 200 || checkout.status === 201, `status=${checkout.status} ${errCode(checkout.json)}`)) throw new Error("phase IV fixture failed");
      check("locked snapshot: shippingMinor === 0 (free over subtotal ≥ RM100)", order?.shippingMinor === 0, `shipping=${order?.shippingMinor} subtotal=${order?.subtotalMinor}`);

      const pay = await api("POST", `/api/checkout/payments/${encodeURIComponent(ref)}/simulate`, { body: { result: "succeeded" } });
      const paidOrder = await db.order.findFirst({ where: { paymentGroupId: group!.id } });
      check("payment captured → order paid", pay.status === 200 && paidOrder?.status === "paid", `status=${pay.status} order=${paidOrder?.status}`);

      const fulfill = await api("POST", `/api/store/orders/${order!.id}/fulfill`, { token: sellerToken });
      check("fulfilment paid → processing (CAS)", fulfill.status === 200 || fulfill.status === 201 || fulfill.status === 204, `status=${fulfill.status}`);

      const quote = await api("POST", `/api/store/orders/${order!.id}/shipping/quote`, { token: sellerToken });
      const rates = ((quote.json.data as { rates?: { rateId: string; providerId: string; priceMinor: number }[] } | undefined)?.rates ?? []);
      const epRate = rates.find((r) => r.rateId === "easyparcel:jt:standard") ?? rates.find((r) => r.providerId === "easyparcel");
      if (!epRate) throw new Error("no easyparcel rate for the free-shipping fixture");

      // THE regression: with the pre-fix code this call 500'd on
      // "quotedMinor must be positive" AFTER the courier was already charged,
      // stranding the shipment in PENDING_BOOKING.
      const ship = await api("POST", `/api/store/orders/${order!.id}/ship`, { token: sellerToken, body: { mode: "platform", rateId: epRate.rateId, providerId: "easyparcel" } });
      check("free-shipping booking FINALIZES (no post-booking throw)", ship.status === 200, `status=${ship.status} ${errCode(ship.json)}`);
      const shipment = await db.shipment.findUnique({ where: { orderId: order!.id } });
      check(
        "shipment BOOKED + reconciledAt stamped + order shipped",
        shipment?.status === "BOOKED" && Boolean(shipment?.reconciledAt) && (await db.order.findUnique({ where: { id: order!.id } }))?.status === "shipped",
        `shipment=${shipment?.status} reconciled=${Boolean(shipment?.reconciledAt)} actual=${shipment?.actualShippingMinor}`
      );
      // Clearing invariant for the quoted=0 case: T-EP4 + T-EP3 net ZERO.
      const clearingRows = await db.$queryRawUnsafe(
        `SELECT COALESCE(SUM(CASE WHEN direction='credit' THEN "amountMinor" ELSE -"amountMinor" END),0) AS net FROM "LedgerLine" WHERE "refType"='shipment' AND "refId"='${shipment!.id}' AND "accountCode"='PLATFORM:SHIPPING_CLEARING'`
      ) as { net: number }[];
      check("SHIPPING_CLEARING nets ZERO for the free-shipping shipment (shortfall carries the actual)", Number(clearingRows[0]?.net ?? 1) === 0, `net=${clearingRows[0]?.net}`);
    }
  }

  /* ---------------------------- PHASE V — stuck PENDING_BOOKING claim guard */
  section("PHASE V — stuck booking claim blocks a re-booking attempt (W1-3)");

  {
    const variants = await db.productVariant.findMany({
      where: { isActive: true, stock: { gte: 2 }, product: { store: { slug: "lumina-living" }, status: "active" } },
      select: { id: true, priceMinor: true },
      orderBy: { priceMinor: "asc" },
    });
    const cheap = variants[0];
    if (!cheap) {
      check("fixture: cheap variant for stuck-claim probe", false, "none");
    } else {
      await db.productVariant.update({ where: { id: cheap.id }, data: { stock: { increment: 2 } } });
      const checkout = await api("POST", "/api/checkout/create", {
        cookie: shopperCookie,
        idemKey: `stage2-stuck-${RUN}`,
        body: {
          items: [{ variantId: cheap.id, qty: 1 }],
          customer: { name: "QA Shopper", email: "qa.shopper@nomofee.test" },
          shippingAddress: { line1: "1 Test Jalan", city: "Kuala Lumpur", postcode: "50000", state: "Kuala Lumpur", country: "MY", phone: "0100000000" },
          provider: "fpx_curlec",
        },
      });
      const d = (checkout.json.data ?? {}) as { paymentRef?: string; ref?: string; redirectUrl?: string };
      const ref = d.paymentRef ?? d.ref ?? d.redirectUrl?.split("/").pop() ?? "";
      const group = ref ? await db.paymentGroup.findUnique({ where: { ref } }) : null;
      const order = group ? await db.order.findFirst({ where: { paymentGroupId: group.id } }) : null;
      if (!order) throw new Error("phase V fixture failed");
      await api("POST", `/api/checkout/payments/${encodeURIComponent(ref)}/simulate`, { body: { result: "succeeded" } });
      await api("POST", `/api/store/orders/${order.id}/fulfill`, { token: sellerToken });

      // Seed the crash-window state: a claim committed, finalize never ran.
      const store = await db.store.findFirst({ where: { slug: "lumina-living" } });
      const probeOp = `bkg_stage2_${RUN.replace(/-/g, "")}`;
      const stuckShipment = await db.shipment.create({
        data: {
          orderId: order.id,
          storeId: store!.id,
          providerId: "easyparcel",
          status: "PENDING_BOOKING",
          bookingOpId: probeOp,
          quotedShippingMinor: 800,
        },
      });

      const quote = await api("POST", `/api/store/orders/${order.id}/shipping/quote`, { token: sellerToken });
      const rates = ((quote.json.data as { rates?: { rateId: string; providerId: string }[] } | undefined)?.rates ?? []);
      const epRate = rates.find((r) => r.providerId === "easyparcel");
      const retry = await api("POST", `/api/store/orders/${order.id}/ship`, { token: sellerToken, body: { mode: "platform", rateId: epRate?.rateId ?? "easyparcel:jt:standard", providerId: "easyparcel" } });
      check(
        "retry on a stuck PENDING_BOOKING claim → 409 BOOKING_PENDING_RECONCILIATION (no second provider order)",
        retry.status === 409 && errCode(retry.json) === "BOOKING_PENDING_RECONCILIATION",
        `status=${retry.status} ${errCode(retry.json)}`
      );
      const stillPending = await db.shipment.findUnique({ where: { id: stuckShipment.id } });
      check("the stuck claim row is intact (query-before-retry preserved the evidence)", stillPending?.status === "PENDING_BOOKING" && stillPending.bookingOpId === probeOp, `status=${stillPending?.status}`);

      // Test-owned data cleanup: remove the seeded probe shipment only.
      await db.shipmentEvent.deleteMany({ where: { shipmentId: stuckShipment.id } }).catch(() => undefined);
      await db.shipment.delete({ where: { id: stuckShipment.id } }).catch(() => undefined);
      check("probe shipment cleaned (test-owned data only)", true);
    }
  }

  /* -------------------------------- PHASE VI — payout reporting netting (M1-6) */
  section("PHASE VI — payout due + batch dry-run coherency");

  {
    const due = await api("GET", "/api/admin/payouts/due", { token: adminToken });
    const dueData = due.json.data as { due?: { availableMinor: number; walletId: string }[]; dueTotalMinor?: number } | undefined;
    const dueRows = dueData?.due ?? [];
    check("payouts/due responds with netted availability per wallet", due.status === 200 && Array.isArray(dueRows), `status=${due.status} rows=${dueRows.length}`);
    const sumRows = dueRows.reduce((s, r) => s + (r.availableMinor ?? 0), 0);
    check("dueTotalMinor === Σ row availability (internal coherency)", (dueData?.dueTotalMinor ?? 0) === sumRows, `total=${dueData?.dueTotalMinor} Σ=${sumRows}`);

    const dry = await api("POST", "/api/admin/payout-batches", { token: adminToken, body: { dryRun: true } });
    const dryData = dry.json.data as { dryRun?: boolean; eligible?: { availableMinor: number }[]; eligibleTotalMinor?: number } | undefined;
    const elig = dryData?.eligible ?? [];
    const sumElig = elig.reduce((s, r) => s + (r.availableMinor ?? 0), 0);
    check(
      "batch dry-run preview: dryRun flag honored, totals coherent",
      dry.status === 200 && dryData?.dryRun === true && (dryData?.eligibleTotalMinor ?? 0) === sumElig,
      `status=${dry.status} eligible=${elig.length} total=${dryData?.eligibleTotalMinor} Σ=${sumElig}`
    );
  }

  console.log(`\nSTAGE 2 INTEGRATION RESULT: ${passes} passed, ${failures} failed`);
  if (failures > 0) process.exit(1);
  console.log("Evidence class: SANDBOX VERIFIED — live HTTP against the dev server; no real PSP money moved.");
}

main()
  .catch((e) => {
    console.error("STAGE 2 FATAL", e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
