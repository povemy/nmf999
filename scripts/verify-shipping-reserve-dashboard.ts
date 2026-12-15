// ============================================================================
// SHIPPING-RESERVE DASHBOARD — API verification (read-only, zero residue).
// Hits the live dev server with an MFA-minted superadmin session and
// DB-truths every number the new /api/admin/shipping-reserve returns:
//   1. envelope + shape (summary/aging/items/sellers/policy/shipments)
//   2. ledger truth (CR−DR on PLATFORM:SHIPPING_RESERVE) vs API number
//   3. projection truth (Σ remaining over reserve rows) vs API number
//   4. reconciled flag correctness + the same equation the finint
//      watchdog derives
//   5. filter tabs: open/closed/all item counts vs DB
//   6. per-seller shipping P&L (Option A panel): exact row-by-row match vs
//      DB-recomputed T-EP2/T-EP3 wallet maps + structural exclusion of
//      platform-borne/retained money + internal net consistency
// ============================================================================
import { db } from "@/lib/db";
import { decryptSecret, base32Decode, totpCode, totpCounterAt } from "@/lib/mfa";

const BASE = process.env.RAILS_BASE ?? "http://127.0.0.1:3002";
let pass = 0;
let fail = 0;
const results: string[] = [];

function report(name: string, ok: boolean, detail: string) {
  if (ok) { pass++; results.push(`  PASS ${name} — ${detail}`); }
  else { fail++; results.push(`  FAIL ${name} — ${detail}`); }
}

async function api(method: string, path: string, token: string | null) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  let json: { data?: unknown; error?: { code?: string; message?: string } } = {};
  try { json = (await res.json()) as typeof json; } catch { /* empty */ }
  return { status: res.status, code: json.error?.code ?? null, data: json.data };
}

async function mintAdmin(email: string, password: string): Promise<string> {
  const enr = await db.adminMfaEnrollment.findFirst({
    where: { admin: { email } },
    include: { admin: { select: { id: true } } },
  });
  if (!enr?.confirmedAt) throw new Error(`no confirmed enrollment for ${email}`);
  const secret = base32Decode(decryptSecret(enr.secretEnc));
  const lres = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, portal: "admin" }),
  });
  const ljson = (await lres.json()) as { data?: { mfaRequired?: boolean; challenge?: string } };
  if (!ljson.data?.mfaRequired || !ljson.data.challenge) throw new Error(`login did not demand MFA for ${email}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Date.now();
    const counter = totpCounterAt(Math.floor(now / 1000));
    if (enr.lastUsedTotpCounter === counter) {
      await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
      continue;
    }
    const code = totpCode(secret, counter);
    const vres = await fetch(`${BASE}/api/auth/mfa/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challenge: ljson.data.challenge, code }),
    });
    const vjson = (await vres.json()) as { data?: { token?: string } };
    if (vjson.data?.token) return vjson.data.token;
    await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
  }
  throw new Error(`MFA verify failed for ${email}`);
}

async function main() {
  console.log(`shipping-reserve dashboard API verify — ${new Date().toISOString()} — target ${BASE}`);
  const token = await mintAdmin("admin@nomofee.io", "Admin123!");

  // ---- DB truth first
  const rows = await db.shippingReserve.findMany({
    select: { walletId: true, allocatedMinor: true, consumedMinor: true, refundedMinor: true, releasedMinor: true, status: true, createdAt: true },
  });
  const remaining = (r: { allocatedMinor: number; consumedMinor: number; refundedMinor: number }) =>
    Math.max(0, r.allocatedMinor - r.consumedMinor - r.refundedMinor);
  const dbProjection = rows.reduce((s, r) => s + remaining(r), 0);
  const dbOpen = rows.filter((r) => r.status !== "closed" && remaining(r) > 0).length;
  const dbClosed = rows.length - dbOpen;
  const grouped = await db.ledgerLine.groupBy({
    by: ["accountCode", "direction"],
    where: { accountCode: { in: ["PLATFORM:SHIPPING_RESERVE", "PLATFORM:SHIPPING_CLEARING", "PLATFORM:EP_PREPAID"] } },
    _sum: { amountMinor: true },
  });
  const bal = (code: string) =>
    grouped.filter((g) => g.accountCode === code)
      .reduce((s, g) => s + (g.direction === "credit" ? g._sum.amountMinor ?? 0 : -(g._sum.amountMinor ?? 0)), 0);
  const dbLedger = bal("PLATFORM:SHIPPING_RESERVE");

  // ---- 1) envelope + shape (default filter = open)
  const r1 = await api("GET", "/api/admin/shipping-reserve", token);
  const d1 = r1.data as {
    summary?: Record<string, number>;
    ledgerBalanceMinor?: number;
    projectionBalanceMinor?: number;
    reconciled?: boolean;
    clearingBalanceMinor?: number;
    prepaidBalanceMinor?: number;
    aging?: unknown[];
    items?: unknown[];
    sellers?: { walletId: string; sellerName: string | null; ordersWithShipping: number; currentlyHeldMinor: number; releasedMinor: number; unusedCreditedMinor: number; unusedCreditEvents: number; shortfallBorneMinor: number; shortfallEvents: number; netShippingPnlMinor: number }[];
    policy?: Record<string, string>;
    shipments?: { statusCounts?: unknown[]; pendingReconciliation?: number; total?: number };
  } | undefined;
  report("V1 open list responds 200", r1.status === 200 && !!d1, `status=${r1.status}`);
  report("V2 shape complete", Boolean(d1?.summary && Array.isArray(d1?.aging) && Array.isArray(d1?.items) && Array.isArray(d1?.sellers) && d1?.policy && d1?.shipments), "summary/aging/items/sellers/policy/shipments present");

  // ---- 2) money truths
  report("V3 ledger truth matches DB", d1?.ledgerBalanceMinor === dbLedger, `api=${d1?.ledgerBalanceMinor} db=${dbLedger}`);
  report("V4 projection truth matches DB", d1?.projectionBalanceMinor === dbProjection, `api=${d1?.projectionBalanceMinor} db=${dbProjection}`);
  report("V5 reconciled flag correct", d1?.reconciled === (dbLedger === dbProjection), `flag=${d1?.reconciled} (ledger ${dbLedger} vs projection ${dbProjection})`);
  report("V6 clearing + prepaid balances sane", typeof d1?.clearingBalanceMinor === "number" && typeof d1?.prepaidBalanceMinor === "number", `clearing=${d1?.clearingBalanceMinor} prepaid=${d1?.prepaidBalanceMinor}`);

  // ---- 3) counts
  report("V7 open/closed counts match DB", d1?.summary?.openCount === dbOpen && d1?.summary?.closedCount === dbClosed, `api open=${d1?.summary?.openCount} closed=${d1?.summary?.closedCount} · db open=${dbOpen} closed=${dbClosed}`);
  const agingTotal = (d1?.aging as { count: number }[] | undefined)?.reduce((s, b) => s + b.count, 0) ?? -1;
  report("V8 aging buckets sum to open count", agingTotal === dbOpen, `aging total=${agingTotal} open=${dbOpen}`);

  // ---- 4) filter tabs
  for (const f of ["closed", "all", "open"]) {
    const r = await api("GET", `/api/admin/shipping-reserve?filter=${f}`, token);
    const items = (r.data as { items?: unknown[] } | undefined)?.items ?? [];
    const expected = f === "closed" ? dbClosed : f === "open" ? dbOpen : rows.length;
    report(`V9 filter=${f}`, r.status === 200 && (expected === 0 ? items.length === 0 : items.length > 0) && items.length <= Math.min(100, expected), `items=${items.length} expected≤${Math.min(100, expected)}`);
  }

  // ---- 5) unauthorized blocked (no token)
  const r401 = await api("GET", "/api/admin/shipping-reserve", null);
  report("V10 unauthenticated blocked", r401.status === 401, `status=${r401.status}`);

  // ---- 6) per-seller shipping P&L (Option A panel) — DB truth
  const ep2 = await db.ledgerLine.groupBy({
    by: ["walletId", "direction"],
    where: { txn: { txnType: "shipping_diff_return" }, walletId: { not: null } },
    _sum: { amountMinor: true },
    _count: { _all: true },
  });
  const ep3 = await db.ledgerLine.groupBy({
    by: ["walletId", "direction"],
    where: { txn: { txnType: "shipping_shortfall" }, walletId: { not: null } },
    _sum: { amountMinor: true },
    _count: { _all: true },
  });
  const dbCredited = new Map<string, number>();
  const dbCreditedEvents = new Map<string, number>();
  for (const g of ep2) {
    if (!g.walletId || g.direction !== "credit") continue;
    dbCredited.set(g.walletId, (dbCredited.get(g.walletId) ?? 0) + (g._sum.amountMinor ?? 0));
    dbCreditedEvents.set(g.walletId, (dbCreditedEvents.get(g.walletId) ?? 0) + g._count._all);
  }
  const dbBorne = new Map<string, number>();
  const dbBorneEvents = new Map<string, number>();
  for (const g of ep3) {
    if (!g.walletId || g.direction !== "debit") continue;
    dbBorne.set(g.walletId, (dbBorne.get(g.walletId) ?? 0) + (g._sum.amountMinor ?? 0));
    dbBorneEvents.set(g.walletId, (dbBorneEvents.get(g.walletId) ?? 0) + g._count._all);
  }
  const dbReserve = new Map<string, { orders: number; held: number; released: number }>();
  for (const r of rows) {
    const acc = dbReserve.get(r.walletId) ?? { orders: 0, held: 0, released: 0 };
    acc.orders += 1;
    acc.released += r.releasedMinor;
    const rem = remaining(r);
    if (r.status !== "closed" && rem > 0) acc.held += rem;
    dbReserve.set(r.walletId, acc);
  }
  const dbWalletIds = new Set<string>([...dbReserve.keys(), ...dbCredited.keys(), ...dbBorne.keys()]);
  const apiSellers = d1?.sellers ?? [];
  const apiByWallet = new Map(apiSellers.map((s) => [s.walletId, s]));
  report("V11 seller rows cover the DB wallet union", apiSellers.length === Math.min(dbWalletIds.size, 100) && [...dbWalletIds].every((w) => apiByWallet.has(w)), `api=${apiSellers.length} db-union=${dbWalletIds.size}`);
  let rowMatches = 0;
  let rowMismatches: string[] = [];
  for (const w of dbWalletIds) {
    const s = apiByWallet.get(w);
    if (!s) { rowMismatches.push(`${w} missing`); continue; }
    const cred = dbCredited.get(w) ?? 0;
    const borneAmt = dbBorne.get(w) ?? 0;
    const st = dbReserve.get(w) ?? { orders: 0, held: 0, released: 0 };
    const ok =
      s.unusedCreditedMinor === cred &&
      s.unusedCreditEvents === (dbCreditedEvents.get(w) ?? 0) &&
      s.shortfallBorneMinor === borneAmt &&
      s.shortfallEvents === (dbBorneEvents.get(w) ?? 0) &&
      s.ordersWithShipping === st.orders &&
      s.currentlyHeldMinor === st.held &&
      s.releasedMinor === st.released &&
      s.netShippingPnlMinor === cred - borneAmt;
    if (ok) rowMatches++;
    else rowMismatches.push(`${w}: api cred=${s.unusedCreditedMinor}/ev=${s.unusedCreditEvents} borne=${s.shortfallBorneMinor}/ev=${s.shortfallEvents} ord=${s.ordersWithShipping} held=${s.currentlyHeldMinor} rel=${s.releasedMinor} net=${s.netShippingPnlMinor} · db cred=${cred} borne=${borneAmt} ord=${st.orders} held=${st.held} rel=${st.released}`);
  }
  report("V12 every seller row matches DB truth", rowMismatches.length === 0, `${rowMatches}/${dbWalletIds.size} rows exact${rowMismatches.length ? " — " + rowMismatches.slice(0, 2).join("; ") : ""}`);
  const netOk = apiSellers.every((s) => s.netShippingPnlMinor === s.unusedCreditedMinor - s.shortfallBorneMinor);
  report("V13 net = credited − borne on every row", netOk, `${apiSellers.length} rows consistent`);
  // Structural exclusion: platform-borne T-EP3 debits (REVENUE_ADJUST, no
  // walletId) must never leak into the seller panel.
  const allShortfallDebits = await db.ledgerLine.aggregate({
    where: { txn: { txnType: "shipping_shortfall" }, direction: "debit" },
    _sum: { amountMinor: true },
  });
  const sellerBorneTotal = [...dbBorne.values()].reduce((a, b) => a + b, 0);
  const apiBorneTotal = apiSellers.reduce((a, s) => a + s.shortfallBorneMinor, 0);
  report("V14 platform-borne shortfalls excluded from seller P&L", apiBorneTotal === sellerBorneTotal && sellerBorneTotal <= (allShortfallDebits._sum.amountMinor ?? 0), `seller-borne ${sellerBorneTotal} of all debits ${allShortfallDebits._sum.amountMinor ?? 0}`);
  const namedRows = apiSellers.filter((s) => s.sellerName).length;
  report("V15 seller identity resolved", namedRows === apiSellers.length, `${namedRows}/${apiSellers.length} named`);

  console.log(results.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
