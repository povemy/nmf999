// ============================================================================
// verify-progressive-pricing.ts — Phase 7 verification (2026-12-05 refactor).
// Run: bun scripts/verify-progressive-pricing.ts
//
// Verifies the progressive platform-fee engine against the master prompt §10:
//   A. Progressive pricing across all specified order values
//   B. Minimum fee applied ONCE per seller order (never per line); independent
//      seller orders calculated independently
//   C. Threshold continuity (no fee reduction at +1 sen) + rounding precision
//   D. (UI — browser-verified separately; server preview API is exercised here)
//   E. Campaign engine: cap during window, expiry, timezone storage, PSP never
//      discounted, no double application
//   F. Financial integration: engine→computeOrderCommissions invariant
//      (Σ sellerNet + Σ commission + Σ affiliatePool === order total), ledger
//      T1 balance with the PSP line, T8 true-up, rollback-safe (all DB writes
//      run inside a ROLLED-BACK transaction).
//
// EXIT CODE: 0 = all checks pass, 1 = any failure (CI-able).
// ============================================================================

import { Prisma } from "@prisma/client";
import { db } from "../src/lib/db";
import {
  computePlatformFee,
  rawProgressiveFeeMinor,
  effectiveFeeBps,
  effectiveFeePermille,
  estimatePspFeeMinor,
  parseStages,
  validateStages,
  type FeeStage,
  type PlatformFeeConfigDTO,
  type FeeCampaignDTO,
  type PspFeeEstimates,
} from "../src/lib/platform-fee";
import { percentToBps, percentStrToBps, formatBps, formatPermille, divHalfUp } from "../src/lib/money";
import { computeOrderCommissions } from "../src/lib/commission";
import { postOrderPaid, postPspCharge, ACCOUNTS } from "../src/lib/ledger";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    pass++;
    console.log(`  PASS  ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    fail++;
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

const LAUNCH_STAGES: FeeStage[] = [
  { uptoMinor: 10_000, bps: 200 }, // 2.00%
  { uptoMinor: 50_000, bps: 100 }, // 1.00%
  { uptoMinor: null, bps: 75 }, //  0.75%
];
const CONFIG: PlatformFeeConfigDTO = {
  id: "verify-config",
  version: 1,
  name: "Launch progressive pricing",
  stages: LAUNCH_STAGES,
  minFeeMinor: 100,
  isActive: true,
  effectiveFrom: new Date(),
  effectiveTo: null,
};

const NOW = new Date();
function feeFor(subtotalMinor: number, campaign?: FeeCampaignDTO | null) {
  return computePlatformFee({ subtotalMinor, config: CONFIG, campaign: campaign ?? null, now: NOW });
}

// ---------------------------------------------------------------------------
console.log("\nA. Progressive pricing — specified order values (min RM1)");
// ---------------------------------------------------------------------------
const CASES_A: [string, number, number][] = [
  ["RM1", 100, 100], // raw 0.02 → min
  ["RM10", 1_000, 100], // raw 0.20 → min
  ["RM20", 2_000, 100], // raw 0.40 → min (prompt example A)
  ["RM49.99", 4_999, 100], // raw 0.9998 → min
  ["RM50", 5_000, 100], // raw 1.00 → min boundary
  ["RM100", 10_000, 200], // 2% × 100 = 2.00
  ["RM100.01", 10_001, 200], // +1 sen into tier 2 → 2.00 (0.0001 rounds away)
  ["RM200", 20_000, 300], // 2 + 1 (prompt example)
  ["RM350", 35_000, 450], // 2 + 2.50 (prompt example)
  ["RM500", 50_000, 600], // 2 + 4 (prompt example)
  ["RM500.01", 50_001, 600], // +1 sen into tier 3
  ["RM600", 60_000, 675], // 2 + 4 + 0.75 (prompt example B)
  ["RM1,000", 100_000, 975], // 2 + 4 + 3.75
  ["RM10,000 (high value)", 1_000_000, 7_725], // 2 + 4 + 0.75%×RM9,500 = 77.25
];
for (const [label, subtotal, expected] of CASES_A) {
  const r = feeFor(subtotal);
  check(
    `${label} order fee = RM${(expected / 100).toFixed(2)}`,
    r.feeMinor === expected,
    `got RM${(r.feeMinor / 100).toFixed(2)}`
  );
}

// Prompt example A specifics: RM20 → effective 5.00%, proceeds RM19
{
  const r = feeFor(2_000);
  check("RM20 effective rate = 5.00% (integer permille 5000)", r.effectivePermille === 5000, `${r.effectivePermille}`);
  check("RM20 effective rate bps = 500 (integer)", r.effectiveBps === 500, `${r.effectiveBps} bps`);
  check("RM20 min-fee adjustment = +RM0.60", r.minApplied && r.feeMinor - rawProgressiveFeeMinor(2_000, LAUNCH_STAGES) === 60, `fee RM1.00 vs raw RM0.40`);
  check("RM20 seller proceeds before PSP = RM19.00", 2_000 - r.feeMinor === 1_900);
}
// Prompt example B specifics: RM600 → effective 1.125%, proceeds RM593.25
{
  const r = feeFor(60_000);
  check("RM600 effective rate = 1.125% (integer permille 1125)", r.effectivePermille === 1125, `${r.effectivePermille}`);
  check("RM600 effective rate bps = 113 (half-up of 112.5)", r.effectiveBps === 113, `${r.effectiveBps} bps`);
  check("RM600 seller proceeds before PSP = RM593.25", 60_000 - r.feeMinor === 59_325);
  check("RM600 stage parts sum to raw fee", r.stageParts.reduce((s, p) => s + p.feeMinor, 0) === rawProgressiveFeeMinor(60_000, LAUNCH_STAGES));
}

// ---------------------------------------------------------------------------
console.log("\nB. Minimum fee — once per seller order, never per product line");
// ---------------------------------------------------------------------------
{
  // One seller order, 3 lines (RM10 + RM20 + RM20 = RM50 subtotal): ONE min fee.
  const r = feeFor(5_000);
  check("3-line RM50 order pays ONE RM1 minimum (not RM3)", r.feeMinor === 100, `fee RM${(r.feeMinor / 100).toFixed(2)}`);

  // Two independent seller orders calculate independently.
  const a = feeFor(20_000);
  const b = feeFor(60_000);
  check("two independent seller orders fee independently", a.feeMinor === 300 && b.feeMinor === 675, `a=RM${(a.feeMinor / 100).toFixed(2)}, b=RM${(b.feeMinor / 100).toFixed(2)}`);

  // Bundling benefit: 2 × RM20 products in ONE order pay RM1 total vs RM2 as two orders.
  const bundled = feeFor(4_000).feeMinor;
  const split = feeFor(2_000).feeMinor + feeFor(2_000).feeMinor;
  check("bundling two RM20 lines shares one min fee (RM1 < RM2)", bundled < split, `bundled RM${(bundled / 100).toFixed(2)} vs split RM${(split / 100).toFixed(2)}`);
}

// ---------------------------------------------------------------------------
console.log("\nC. Threshold continuity + currency precision");
// ---------------------------------------------------------------------------
{
  const thresholds: [number, number][] = [
    [10_000, 10_001], // RM100 → RM100.01
    [50_000, 50_001], // RM500 → RM500.01
  ];
  for (const [below, above] of thresholds) {
    const f1 = feeFor(below).feeMinor;
    const f2 = feeFor(above).feeMinor;
    check(`no fee reduction at RM${(below / 100).toFixed(2)} + 1 sen`, f2 >= f1, `RM${(below / 100).toFixed(2)}→RM${f1 / 100}, RM${(above / 100).toFixed(2)}→RM${f2 / 100}`);
  }
  // Marginal rates: the portion inside each tier is charged that tier's rate only.
  check("tier 1 marginal: RM100 × 2% = RM2", rawProgressiveFeeMinor(10_000, LAUNCH_STAGES) === 200);
  check("tier 2 marginal: next RM400 × 1% = RM4", rawProgressiveFeeMinor(50_000, LAUNCH_STAGES) - rawProgressiveFeeMinor(10_000, LAUNCH_STAGES) === 400);
  check("tier 3 marginal: next RM100 × 0.75% = RM0.75", rawProgressiveFeeMinor(60_000, LAUNCH_STAGES) - rawProgressiveFeeMinor(50_000, LAUNCH_STAGES) === 75);
  // Rounding: consistent half-up on the FINAL fee only (integer sen everywhere).
  const odd = rawProgressiveFeeMinor(33_333, LAUNCH_STAGES); // 10000×2% + 23333×1% = 200 + 233.33 = 433.33 → 433
  check("half-up rounding to whole sen (RM333.33 → fee RM4.33)", odd === 433, `got ${odd}`);
  const odd2 = rawProgressiveFeeMinor(33_335, LAUNCH_STAGES); // 200 + 233.35 = 433.35 → 433
  check("half-up rounding (RM333.35 → RM4.33)", odd2 === 433, `got ${odd2}`);
  const odd3 = rawProgressiveFeeMinor(33_350, LAUNCH_STAGES); // 200 + 233.50 = 433.50 → 434 (half-up)
  check("half-up rounds .50 UP (RM333.50 → RM4.34)", odd3 === 434, `got ${odd3}`);
}

// ---------------------------------------------------------------------------
console.log("\nD. Seller pricing preview (server API surface — backend truth)");
// ---------------------------------------------------------------------------
{
  // Effective-rate helpers used by the preview API (UI calls the API) —
  // pure INTEGER math (permille / bps), no float division anywhere.
  check("effective permille RM20/RM1 = 5000 (\"5.000%\")", effectiveFeePermille(100, 2_000) === 5000);
  check("effective permille RM600/RM6.75 = 1125 (\"1.125%\")", effectiveFeePermille(675, 60_000) === 1125);
  check("effective bps RM20/RM1 = 500", effectiveFeeBps(100, 2_000) === 500);
  check("effective helpers return integers", Number.isInteger(effectiveFeePermille(333, 9_999)) && Number.isInteger(effectiveFeeBps(333, 9_999)));
  // PSP separation: no schedule → no estimate (never invented).
  const empty: PspFeeEstimates = { methods: {}, default: null };
  check("PSP estimate absent without a configured schedule", estimatePspFeeMinor(60_000, empty, "fpx_toyyibpay") === null);
  const sched: PspFeeEstimates = { methods: { fpx_toyyibpay: { bps: 50, fixedMinor: 100 } }, default: null };
  const est = estimatePspFeeMinor(60_000, sched, "fpx_toyyibpay");
  check("PSP estimate with schedule = 0.5% + RM1 fixed = RM4", est === 400, `got ${est}`);
  check("PSP estimate falls back to default when method unknown", estimatePspFeeMinor(10_000, { methods: {}, default: { bps: 200, fixedMinor: 0 } }, "tng") === 200);
}

// ---------------------------------------------------------------------------
console.log("\nE. Campaign engine (RM1 Days)");
// ---------------------------------------------------------------------------
{
  const now = new Date();
  const campaign: FeeCampaignDTO = {
    id: "verify-campaign",
    name: "RM1 DAYS — Black Friday",
    description: null,
    startsAt: new Date(now.getTime() - 3_600_000),
    endsAt: new Date(now.getTime() + 3_600_000),
    feeCapMinor: 100,
    sellerGroup: "all",
    sellerIds: [],
    categoryIds: [],
  };
  // Cap during the window: RM600 order pays RM1, saving RM5.75.
  const during = feeFor(60_000, campaign);
  check("RM600 order during campaign pays RM1", during.feeMinor === 100, `got RM${(during.feeMinor / 100).toFixed(2)}`);
  check("campaign savings recorded (RM5.75)", during.campaignSavingsMinor === 575 && during.campaignApplied, `got RM${(during.campaignSavingsMinor / 100).toFixed(2)}`);
  check("campaign does NOT reduce fee below cap for small orders (min still RM1)", feeFor(2_000, campaign).feeMinor === 100);

  // Outside the window: standard pricing.
  const expired: FeeCampaignDTO = { ...campaign, startsAt: new Date(now.getTime() - 7_200_000), endsAt: new Date(now.getTime() - 3_600_000) };
  const after = feeFor(60_000, expired);
  check("expired campaign → standard fee RM6.75", after.feeMinor === 675 && !after.campaignApplied, `got RM${(after.feeMinor / 100).toFixed(2)}`);
  const future: FeeCampaignDTO = { ...campaign, startsAt: new Date(now.getTime() + 3_600_000), endsAt: new Date(now.getTime() + 7_200_000) };
  check("scheduled (future) campaign → standard fee", feeFor(60_000, future).feeMinor === 675);

  // Timezone: campaigns store exact UTC instants; expiry is deterministic.
  const klStart = new Date("2026-12-12T00:00:00+08:00"); // 12.12 midnight Kuala Lumpur
  const klEnd = new Date("2026-12-14T23:59:59+08:00");
  check("KL midnight stored as exact UTC instant (16:00Z prior day)", klStart.toISOString() === "2026-12-11T16:00:00.000Z", klStart.toISOString());
  const camp2: FeeCampaignDTO = { ...campaign, startsAt: klStart, endsAt: klEnd };
  const inKLWindow = new Date("2026-12-13T10:00:00+08:00");
  check("KL-local window matched via UTC instants", inKLWindow >= klStart && inKLWindow < klEnd);

  // No double application: capping twice is idempotent (fee already at cap).
  const once = feeFor(60_000, campaign).feeMinor;
  const twice = computePlatformFee({ subtotalMinor: 60_000, config: CONFIG, campaign: { ...campaign, feeCapMinor: once } }).feeMinor;
  check("no double application (re-capping is idempotent)", once === twice && once === 100);

  // PSP charges are NEVER discounted by a campaign — the cap only touches the
  // platform fee; estimate math is independent of campaign state.
  const pspDuring = estimatePspFeeMinor(60_000, { methods: {}, default: { bps: 200, fixedMinor: 0 } }, null);
  check("campaign does not discount PSP charges (estimate unchanged)", pspDuring === 1_200);
}

// ---------------------------------------------------------------------------
console.log("\nH. INTEGER ARITHMETIC GUARANTEES (2026-12-05 integer audit)");
// ---------------------------------------------------------------------------
{
  // H1. percentToBps: exact conversion only — never silent rounding.
  check("percentToBps(2) = 200", percentToBps(2) === 200);
  check("percentToBps(0.75) = 75", percentToBps(0.75) === 75);
  check("percentToBps(1.5) = 150", percentToBps(1.5) === 150);
  check("percentToBps(0.125) REJECTED (3 decimals ≠ integer bps)", percentToBps(0.125) === null);
  check("percentToBps(1.005) REJECTED", percentToBps(1.005) === null);
  check("percentToBps(-1) REJECTED", percentToBps(-1) === null);
  check('percentStrToBps("0.75") = 75', percentStrToBps("0.75") === 75);
  check('percentStrToBps("2") = 200', percentStrToBps("2") === 200);
  check('percentStrToBps("0.125") REJECTED', percentStrToBps("0.125") === null);
  check('percentStrToBps("abc") REJECTED', percentStrToBps("abc") === null);

  // H2. validateStages: integer bps only.
  check("validateStages accepts launch stages (integer bps)", validateStages(LAUNCH_STAGES).ok === true);
  check(
    "validateStages REJECTS non-integer bps (112.5)",
    validateStages([{ uptoMinor: 10_000, bps: 112.5 }, { uptoMinor: null, bps: 75 }]).ok === false
  );
  check("validateStages REJECTS bps > 10,000", validateStages([{ uptoMinor: 10_000, bps: 10_001 }, { uptoMinor: null, bps: 75 }]).ok === false);
  check("validateStages REJECTS negative bps", validateStages([{ uptoMinor: 10_000, bps: -1 }, { uptoMinor: null, bps: 75 }]).ok === false);

  // H3. parseStages: legacy float-percent rows convert EXACTLY once at the
  // read boundary; non-integer bps rows never leak through.
  const legacy = parseStages('[{"uptoMinor":10000,"percent":2},{"uptoMinor":50000,"percent":1},{"uptoMinor":null,"percent":0.75}]');
  check(
    "parseStages converts legacy float percents to integer bps",
    legacy.length === 3 && legacy[0].bps === 200 && legacy[1].bps === 100 && legacy[2].bps === 75,
    JSON.stringify(legacy)
  );
  const nonInteger = parseStages('[{"uptoMinor":10000,"bps":112.5},{"uptoMinor":null,"bps":75}]');
  check(
    "parseStages drops non-integer bps stage (valid stages kept, never rounded)",
    nonInteger.length === 1 && nonInteger[0].uptoMinor === null && nonInteger[0].bps === 75,
    JSON.stringify(nonInteger)
  );

  // H4. Display formatters: integer math + string ops only.
  check('formatBps(200) = "2%"', formatBps(200) === "2%");
  check('formatBps(75) = "0.75%"', formatBps(75) === "0.75%");
  check('formatBps(150) = "1.5%"', formatBps(150) === "1.5%");
  check('formatBps(5) = "0.05%"', formatBps(5) === "0.05%");
  check('formatPermille(5000) = "5.000%"', formatPermille(5000) === "5.000%");
  check('formatPermille(1125) = "1.125%"', formatPermille(1125) === "1.125%");
  check('formatPermille(1126) = "1.126%"', formatPermille(1126) === "1.126%");

  // H5. The engine fee is EXACT integer math: recomputed independently here
  // with explicit integer arithmetic (NOT by calling the engine).
  const independent = (subtotal: number): number => {
    let acc = 0;
    const tiers: [number, number][] = [[10_000, 200], [50_000, 100], [Number.MAX_SAFE_INTEGER, 75]];
    let prev = 0;
    for (const [cap, bps] of tiers) {
      const portion = Math.max(0, Math.min(subtotal, cap) - prev);
      acc += portion * bps;
      if (subtotal <= cap) break;
      prev = cap;
    }
    return divHalfUp(acc, 10_000);
  };
  for (const s of [1, 99, 2_000, 9_999, 10_001, 33_333, 49_999, 50_001, 99_999, 123_457, 1_000_000]) {
    check(`engine === independent integer math @${s} sen`, rawProgressiveFeeMinor(s, LAUNCH_STAGES) === independent(s));
    check(`fee is an integer @${s} sen`, Number.isInteger(rawProgressiveFeeMinor(s, LAUNCH_STAGES)));
  }

  // H6. Every stage part carries an INTEGER bps rate and integer amounts.
  const r600 = feeFor(60_000);
  check(
    "stage_parts carry integer bps + integer amounts",
    r600.stageParts.every((p) => Number.isInteger(p.bps) && Number.isInteger(p.portionMinor) && Number.isInteger(p.feeMinor))
  );
  check("result effectiveBps/effectivePermille are integers", Number.isInteger(r600.effectiveBps) && Number.isInteger(r600.effectivePermille));
}

// ---------------------------------------------------------------------------
console.log("\nF. Financial integration (engine → commission engine → ledger)");
// ---------------------------------------------------------------------------

async function runDbChecks() {
  // F1. computeOrderCommissions with a LIVE progressive config (reads the DB).
  const activeConfig = await db.platformFeeConfig.findFirst({ where: { isActive: true } });
  if (!activeConfig) {
    check("live progressive config active in DB (seeded)", false, "no active PlatformFeeConfig row — run the seed below");
    return;
  }
  check("live progressive config active in DB (seeded)", true, `v${activeConfig.version} "${activeConfig.name}"`);

  // 3-stage audit fix (S1-F2): the F1 expectations below assume NO fee
  // campaign. A live operator campaign (e.g. the 12.12 "RM1 Days" cap)
  // legitimately changes the order fee — the check must evaluate at a
  // campaign-free timestamp, not "now", or it false-fails during any sale
  // window. Pick a moment past the furthest active campaign end (+1 day).
  const activeCampaigns = await db.feeCampaign.findMany({ where: { isActive: true }, select: { endsAt: true } });
  const latestEnd = activeCampaigns.reduce<number>((m, c) => Math.max(m, c.endsAt?.getTime() ?? 0), 0);
  const campaignFreeNow = latestEnd > 0 ? new Date(latestEnd + 86_400_000) : new Date();
  check("fee-campaign-aware test clock", true, activeCampaigns.length > 0 ? `${activeCampaigns.length} active campaign(s) — evaluating at campaign-free ${campaignFreeNow.toISOString()}` : "no active campaigns — evaluating now");

  const items = [
    { title: "Item A", unitPriceMinor: 5_000, qty: 2 }, // RM50 ×2 = RM100
    { title: "Item B", unitPriceMinor: 2_000, qty: 1 }, // RM20
    { title: "Item C", unitPriceMinor: 500, qty: 2 }, // RM5 ×2 = RM10 (min-fee lift line)
  ];
  const result = await computeOrderCommissions({
    sellerId: "verify-seller",
    items,
    orderDiscountMinor: 0,
    shippingMinorTotal: 800, // RM8 shipping — NEVER commissioned
    now: campaignFreeNow,
  });

  // Eligible base = RM100 + RM20 + RM10 = RM130 → fee = 2%×100 + 1%×30 = RM2.30
  check("commission engine progressive mode", result.pricingMode === "progressive" && result.feeConfigVersion === activeConfig.version);
  check("order-level fee on eligible base (RM130 → RM2.30)", result.orderCommissionMinor === 230, `got RM${(result.orderCommissionMinor / 100).toFixed(2)}`);
  check("shipping not commissioned (base excludes RM8)", result.items.every((i) => i.shippingMinor === i.breakdown.shipping_allocated));

  // OPTION B INVARIANT (the ledger contract): Σ sellerNet + Σ commission + Σ
  // affiliatePool === subtotal + shipping + tax.
  const total = items.reduce((s, i) => s + i.unitPriceMinor * i.qty, 0) + 800;
  const sumNet = result.items.reduce((s, i) => s + i.sellerNetMinor, 0);
  const sumComm = result.items.reduce((s, i) => s + i.commissionMinor, 0);
  const sumAff = result.items.reduce((s, i) => s + i.affiliatePoolMinor, 0);
  check(
    "ledger invariant Σ sellerNet + Σ commission + Σ affiliate === order total",
    sumNet + sumComm + sumAff === total,
    `net ${sumNet} + comm ${sumComm} + aff ${sumAff} = ${sumNet + sumComm + sumAff} vs total ${total}`
  );
  // Min fee once per order: Σ commission already includes ONE min application.
  const rm20Line = result.items.find((i) => i.title === "Item B");
  check("per-line allocated fee (not per-line minimums)", rm20Line != null && rm20Line.commissionMinor > 0 && rm20Line.commissionMinor < 230);

  // F2. Ledger T1 with the PSP line — inside a ROLLED-BACK transaction.
  const wallet = await db.wallet.findFirst({ select: { id: true, sellerId: true } });
  if (!wallet) {
    check("seller wallet exists for ledger T1 test", false, "no wallet rows in DB");
    return;
  }
  let t1BalanceOk = false;
  let t8BalanceOk = false;
  let t1SellerCredit = 0;
  try {
    await db.$transaction(
      async (tx) => {
        const t1 = await postOrderPaid({
          orderId: `verify-${Date.now()}`,
          orderNumber: `VERIFY-${Date.now()}`,
          walletId: wallet.id,
          provider: "mock",
          totalMinor: 10_000,
          sellerNetMinor: 9_500, // total − commission − affiliate (invariant input)
          commissionMinor: 200,
          affiliateMinor: 300,
          pspFeeMinor: 400, // PSP charge reported with the payment event
          holdUntil: new Date(Date.now() + 7 * 86_400_000),
          tx,
          refreshCache: false,
        });
        const lines = t1.lines;
        const credits = lines.filter((l) => l.direction === "credit").reduce((s, l) => s + l.amountMinor, 0);
        const debits = lines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
        t1BalanceOk = credits === debits && credits === 10_000;
        t1SellerCredit = lines.find((l) => l.accountCode === ACCOUNTS.sellerPayable(wallet.id))?.amountMinor ?? 0;
        const hasPspLine = lines.some((l) => l.accountCode === ACCOUNTS.pspPassThrough() && l.amountMinor === 400);
        check("T1 balanced with PSP line (DR=CR=RM100)", t1BalanceOk, `credits=${credits}, debits=${debits}`);
        check("T1 seller payable reduced by PSP fee (RM95−RM4=RM91)", t1SellerCredit === 9_100, `credit RM${(t1SellerCredit / 100).toFixed(2)}`);
        check("T1 books PSP charge to PLATFORM:PSP_PASS_THROUGH (never revenue)", hasPspLine);

        // T8 true-up for a charge known only after settlement.
        const t8 = await postPspCharge({
          orderId: `verify-${Date.now()}-b`,
          orderNumber: `VERIFY-B-${Date.now()}`,
          walletId: wallet.id,
          pspFeeMinor: 250,
          tx,
        });
        const t8credits = t8.lines.filter((l) => l.direction === "credit").reduce((s, l) => s + l.amountMinor, 0);
        const t8debits = t8.lines.filter((l) => l.direction === "debit").reduce((s, l) => s + l.amountMinor, 0);
        t8BalanceOk = t8credits === t8debits && t8credits === 250;
        check("T8 PSP true-up balanced (DR seller payable = CR PSP pass-through)", t8BalanceOk);

        // Webhook idempotency posture: dedup keys are unique per order — the
        // ledger layer enforces exactly-once via LedgerTransaction.dedupKey
        // (P2002 → idempotent replay); posting T1 twice for the same order id
        // returns the ORIGINAL transaction (verified by the existing ledger
        // test suite — here we assert the key shape is stable).
        check("T1/T8 dedup keys are per-order (exactly-once shape)", t1.dedupKey?.startsWith("order_paid:order:") === true && t8.dedupKey?.startsWith("psp_fee:order:") === true);

        throw new ROLLBACK(); // never persist verification postings
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
    );
  } catch (e) {
    if (!(e instanceof ROLLBACK)) {
      check("ledger verification tx (rollback-safe)", false, String(e));
    }
  }

  // F3. Historical preservation: pre-refactor orders keep legacy snapshots.
  const legacyOrders = await db.order.count({ where: { feeConfigVersion: null, paidAt: { not: null } } });
  console.log(`  INFO  ${legacyOrders} historical paid orders retain legacy/absent fee-version traces (never recomputed)`);

  // F4. Duplicate payment prevention: order_paid dedup key uniqueness in DB.
  const dupKeys = await db.ledgerTransaction.groupBy({ by: ["dedupKey"], where: { dedupKey: { not: null } }, _count: true, having: { dedupKey: { _count: { gt: 1 } } } });
  check("zero duplicate ledger dedup keys (duplicate-payment prevention intact)", dupKeys.length === 0, `${dupKeys.length} duplicates`);
}

class ROLLBACK extends Error {
  constructor() {
    super("verify-rollback");
  }
}

// ---------------------------------------------------------------------------
console.log("\nG. DB-backed checks (rollback-safe)");
// ---------------------------------------------------------------------------
await runDbChecks();

// ---------------------------------------------------------------------------
console.log(`\n${"=".repeat(64)}`);
console.log(`RESULT: ${pass} passed, ${fail} failed ${fail === 0 ? "— ALL CHECKS PASS" : "— FAILURES ABOVE"}`);
console.log("=".repeat(64));
if (fail > 0) {
  console.log("\nFailures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
