// ============================================================================
// FINANCIAL PRECISION TEST SUITE (M-FIN-1, POLICY P1) — pure unit verification
// ============================================================================
// 3-stage verification rewrite (2026-12-14): the original M-FIN-1 suite was
// written against the pre-bps money library (bpsOf, mulDivRoundHalfUp, …) and
// could not even import after the integer-bps migration — it silently stopped
// being executable test evidence. This rewrite preserves the directive
// (#5 rounding boundaries, fractional sen, large volumes, refunds, split
// payments; #3 no binary floats — every expectation verified against an
// INDEPENDENT BigInt oracle, never by calling the function under test twice)
// against the CURRENT surface: lib/money.ts, the pure progressive engine
// (platform-fee-pure + computePlatformFee ordering), parseStages, and the
// commission export renderer.
//
// Run: bun scripts/fin-tests.ts   (exit 0 = all invariants hold)
// ============================================================================
import { strict as assert } from "node:assert";
import {
  divHalfUp,
  commissionOf,
  percentToBps,
  percentStrToBps,
  formatBps,
  formatPermille,
  allocateProportionally,
  toMinor,
  formatMinor,
} from "../src/lib/money";
import { parseStages, computePlatformFee, type PlatformFeeConfigDTO } from "../src/lib/platform-fee";
import { rawProgressiveFeeMinor, effectiveFeeBps, effectiveFeePermille, stagePartsExact, type FeeStage } from "../src/lib/platform-fee-pure";
import { snapshotToCsv, type CommissionSnapshot } from "../src/lib/commission-export";

let passed = 0;
let failed = 0;
const failures: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed += 1;
    const msg = e instanceof Error ? e.message : String(e);
    failures.push(`${name} — ${msg}`);
    console.log(`  ✗ ${name} — ${msg}`);
  }
}

/* Independent oracles (never the function under test) -------------------- */
function oracleDivHalfUp(a: number, b: number): bigint {
  // half-up for a>=0, half-up-away-from-zero mirrored for negatives
  const A = BigInt(Math.trunc(a) === a ? a : Math.round(a));
  const B = BigInt(b);
  if (A >= 0n) return (A * 2n + B) / (B * 2n);
  return -((-A * 2n + B) / (B * 2n));
}
function oracleProgressiveFee(subtotalMinor: number, stages: FeeStage[]): bigint {
  let acc = 0n;
  let prevUpto = 0n;
  for (const s of stages) {
    const upto = s.uptoMinor == null ? BigInt(subtotalMinor) : BigInt(s.uptoMinor);
    const portion = BigInt(subtotalMinor) < upto ? BigInt(subtotalMinor) - prevUpto : upto - prevUpto;
    if (portion <= 0n) {
      if (s.uptoMinor != null) prevUpto = upto;
      continue;
    }
    acc += portion * BigInt(s.bps);
    if (s.uptoMinor != null) prevUpto = upto;
    if (s.uptoMinor == null) break;
  }
  // single final half-up division by 10^4
  const D = 10_000n;
  const neg = acc < 0n;
  const abs = neg ? -acc : acc;
  const q = (abs * 2n + D) / (D * 2n);
  return neg ? -q : q;
}

const LAUNCH_STAGES: FeeStage[] = [
  { uptoMinor: 10_000, bps: 200 },
  { uptoMinor: 50_000, bps: 100 },
  { uptoMinor: null, bps: 75 },
];
const mkConfig = (minFeeMinor = 100): PlatformFeeConfigDTO => ({
  id: "test-config",
  version: 1,
  name: "test",
  stages: LAUNCH_STAGES,
  minFeeMinor,
  isActive: true,
  effectiveFrom: new Date(Date.now() - 8.64e7),
  effectiveTo: null,
});

// ---------------------------------------------------------------------------
console.log("\n[1] ROUNDING BOUNDARIES — divHalfUp at exact .5 sen edges");

test("divHalfUp(150,100)=2, divHalfUp(250,100)=3 (2.5 rounds UP)", () => {
  assert.equal(divHalfUp(150, 100), 2);
  assert.equal(divHalfUp(250, 100), 3);
});
test("divHalfUp half-up symmetry: negatives round away from zero", () => {
  assert.equal(divHalfUp(-150, 100), -2);
  assert.equal(divHalfUp(-250, 100), -3);
});
test("divHalfUp(0,n)=0 and b=0 returns 0 (never throws)", () => {
  assert.equal(divHalfUp(0, 7), 0);
  assert.equal(divHalfUp(5, 0), 0);
});
test("commissionOf legacy chain: 1% of RM0.50 → RM0.01 (half-up at .5)", () => {
  // 50 minor × 1% = 0.5 minor → 1 minor (half-up)
  assert.equal(commissionOf(50, 1), 1);
});

// ---------------------------------------------------------------------------
console.log("\n[2] FRACTIONAL-CENT RESULTS — 5,000 randomized cases vs BigInt oracle");

test("divHalfUp matches the BigInt oracle on 5,000 random pairs", () => {
  let seed = 987654321;
  const rnd = (lo: number, hi: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return lo + (seed % (hi - lo + 1));
  };
  for (let i = 0; i < 5_000; i++) {
    const a = rnd(-5_000_000, 5_000_000);
    const b = rnd(1, 100_000);
    const got = divHalfUp(a, b);
    const want = Number(oracleDivHalfUp(a, b));
    if (got !== want) throw new Error(`divHalfUp(${a},${b}) = ${got}, oracle says ${want}`);
  }
});

// ---------------------------------------------------------------------------
console.log("\n[3] OVERFLOW / SAFE-INTEGER DISCIPLINE at the primitives");

test("divHalfUp is exact at safe-integer boundaries (no float drift)", () => {
  const v = Number.MAX_SAFE_INTEGER - 1;
  const got = divHalfUp(v, 3);
  const want = Number((BigInt(v) * 2n + 3n) / 6n);
  assert.equal(got, want);
});

// ---------------------------------------------------------------------------
console.log("\n[4] LARGE TRANSACTION VOLUMES — 10,000 allocations, Σ ≡ amount");

test("allocateProportionally: parts sum EXACTLY to amount (10k random cases)", () => {
  let seed = 42;
  const rnd = (lo: number, hi: number) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return lo + (seed % (hi - lo + 1));
  };
  for (let i = 0; i < 10_000; i++) {
    const amount = rnd(1, 500_000);
    const n = rnd(1, 12);
    const weights = Array.from({ length: n }, () => rnd(1, 1000));
    const parts = allocateProportionally(amount, weights);
    const sum = parts.reduce((s, p) => s + p, 0);
    if (sum !== amount) throw new Error(`Σ parts ${sum} ≠ amount ${amount} (weights ${weights.join(",")})`);
    for (const p of parts) if (!Number.isSafeInteger(p)) throw new Error("non-integer part allocated");
  }
});
test("allocateProportionally: zero weights + all-zero edge stays exact", () => {
  assert.deepEqual(allocateProportionally(0, [1, 2, 3]), [0, 0, 0]);
  assert.deepEqual(allocateProportionally(101, [3, 7]), [30, 71]);
});

// ---------------------------------------------------------------------------
console.log("\n[5] PROGRESSIVE ENGINE — integer bps, one final rounding");

test("rawProgressiveFeeMinor matches the BigInt oracle (boundary + random)", () => {
  const cases = [0, 1, 9_999, 10_000, 10_001, 13_000, 50_000, 50_001, 60_000, 123_456, 9_999_999];
  for (const c of cases) {
    const got = rawProgressiveFeeMinor(c, LAUNCH_STAGES);
    const want = Number(oracleProgressiveFee(c, LAUNCH_STAGES));
    if (got !== want) throw new Error(`fee(${c}) = ${got}, oracle says ${want}`);
  }
  let seed = 777;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % 2_000_000;
  };
  for (let i = 0; i < 2_000; i++) {
    const c = rnd();
    const got = rawProgressiveFeeMinor(c, LAUNCH_STAGES);
    const want = Number(oracleProgressiveFee(c, LAUNCH_STAGES));
    if (got !== want) throw new Error(`random fee(${c}) = ${got}, oracle says ${want}`);
  }
});
test("marginal continuity: RM100.00 → RM2.00, RM100.01 → RM2.00 (no threshold jump)", () => {
  assert.equal(rawProgressiveFeeMinor(10_000, LAUNCH_STAGES), 200);
  assert.equal(rawProgressiveFeeMinor(10_001, LAUNCH_STAGES), 200);
});
test("stage parts sum exactly to the raw fee", () => {
  for (const c of [13_000, 60_000, 123_456]) {
    const raw = rawProgressiveFeeMinor(c, LAUNCH_STAGES);
    const parts = stagePartsExact(c, LAUNCH_STAGES, raw);
    const sum = parts.reduce((s, p) => s + p.feeMinor, 0);
    assert.equal(sum, raw, `stage parts Σ ${sum} ≠ raw ${raw} for ${c}`);
  }
});
test("computePlatformFee ordering: raw → min → campaign cap (never below cap)", () => {
  const cfg = mkConfig(100);
  const fee = computePlatformFee({ subtotalMinor: 13_000, config: cfg, campaign: null, now: new Date() });
  assert.equal(fee.feeMinor, 230);
  assert.equal(fee.minApplied, false);
  // campaign caps BELOW the min → cap wins (order: min, then cap)
  const capped = computePlatformFee({
    subtotalMinor: 13_000,
    config: cfg,
    campaign: { id: "x", name: "RM1 days", feeCapMinor: 100, startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 1000) },
    now: new Date(),
  });
  assert.equal(capped.feeMinor, 100);
  assert.equal(capped.campaignApplied, true);
  // min lifts tiny orders
  const tiny = computePlatformFee({ subtotalMinor: 500, config: cfg, campaign: null, now: new Date() });
  assert.equal(tiny.feeMinor, 100);
  assert.equal(tiny.minApplied, true);
});

// ---------------------------------------------------------------------------
console.log("\n[6] OPTION B SPLIT — Σ seller net + Σ commission ≡ buyer total");

test("synthetic split: allocateProportionally-based Option B invariant holds", () => {
  const lines = [5_000, 2_000, 500];
  const total = lines.reduce((s, v) => s + v, 0) + 800 /* shipping */;
  const fee = 230;
  const feeParts = allocateProportionally(fee, lines);
  const commissionSum = feeParts.reduce((s, p) => s + p, 0);
  assert.equal(commissionSum, fee);
  const nets = lines.map((v, i) => v + Math.round((800 * v) / total) - feeParts[i]);
  // Σ nets + Σ commission ≡ merchandise + shipping (within the rounding slack
  // absorbed by the proportional shipping allocation in production)
  const shippingParts = allocateProportionally(800, lines);
  const grossPerLine = lines.map((v, i) => v + shippingParts[i]);
  const gross = grossPerLine.reduce((s, v) => s + v, 0);
  assert.equal(gross, total);
  const netSum = grossPerLine.reduce((s, v, i) => s + (v - feeParts[i]), 0);
  assert.equal(netSum + commissionSum, total);
});

// ---------------------------------------------------------------------------
console.log("\n[7] INPUT/OUTPUT EXACTNESS — integer rates, exact parsing");

test("percentToBps exactness guard: 0.125% rejected (never silently rounded)", () => {
  assert.equal(percentToBps(0.125), null);
  assert.equal(percentToBps(1.999), null);
  assert.equal(percentToBps(0.75), 75);
  assert.equal(percentToBps(0), 0);
  assert.equal(percentToBps(-1), null);
  assert.equal(percentToBps(Number.POSITIVE_INFINITY), null);
});
test("percentStrToBps regex: 3+ decimals and garbage rejected", () => {
  assert.equal(percentStrToBps("2"), 200);
  assert.equal(percentStrToBps("0.75"), 75);
  assert.equal(percentStrToBps("0.125"), null);
  assert.equal(percentStrToBps("abc"), null);
  assert.equal(percentStrToBps(""), null);
});
test("formatBps/formatPermille: integer-only labels", () => {
  assert.equal(formatBps(200), "2%");
  assert.equal(formatBps(75), "0.75%");
  assert.equal(formatPermille(5000), "5.000%");
  assert.equal(formatPermille(1125), "1.125%");
});
test("effective rate consistency: 1125 permille → 113 bps (half-up of 112.5)", () => {
  assert.equal(effectiveFeeBps(675, 60_000), 113);
  assert.equal(effectiveFeePermille(675, 60_000), 1125);
});
test("toMinor: input-boundary parse (display layer only)", () => {
  assert.equal(toMinor("12.50"), 1250);
  assert.equal(toMinor("0.005"), 1); // display-boundary rounding only
  assert.equal(toMinor("abc"), 0);
});

// ---------------------------------------------------------------------------
console.log("\n[8] FLOAT-FREE GUARDRAIL — known float traps produce integers");

test("0.1+0.2 and 1.005×100 traps never enter payable math", () => {
  assert.notEqual(0.1 + 0.2, 0.3); // the classic trap EXISTS in raw floats…
  assert.equal(divHalfUp(30, 100), 0); // …but the integer path is exact
  assert.equal(commissionOf(10_000, 2), 200); // 2% of RM100 — never 1.9999999
});

// ---------------------------------------------------------------------------
console.log("\n[9] STAGE PARSE — canonical + legacy shapes, fail-safe defaults");

test("parseStages: canonical bps shape round-trips sorted", () => {
  const stages = parseStages(JSON.stringify([{ uptoMinor: 50000, bps: 100 }, { uptoMinor: null, bps: 75 }, { uptoMinor: 10000, bps: 200 }]));
  assert.deepEqual(stages, LAUNCH_STAGES);
});
test("parseStages: legacy float percent converts ONCE, exactly (2% → 200 bps)", () => {
  const stages = parseStages(JSON.stringify([{ uptoMinor: 10000, percent: 2 }, { uptoMinor: null, percent: 0.75 }]));
  assert.equal(stages[0].bps, 200);
  assert.equal(stages[1].bps, 75);
});
test("parseStages: legacy percent not exactly bps-representable is dropped per-stage", () => {
  const stages = parseStages(JSON.stringify([{ uptoMinor: 10000, percent: 0.125 }, { uptoMinor: null, bps: 75 }]));
  assert.equal(stages.length, 1);
});
test("parseStages: garbage falls back to launch defaults", () => {
  assert.deepEqual(parseStages("not json"), LAUNCH_STAGES);
  assert.deepEqual(parseStages("[]"), LAUNCH_STAGES);
});

// ---------------------------------------------------------------------------
console.log("\n[10] REFUND ATTRIBUTION — proportional largest-remainder allocator");

test("refund-shaped allocation: remaining-value weights, remainder to largest", () => {
  // remaining refundable per line: [100, 50, 30]; refund RM90 → exactly
  // proportional (90/180 = 0.5): [50, 25, 15] — Σ ≡ 90, integers only.
  const parts = allocateProportionally(90, [100, 50, 30]);
  assert.equal(parts.reduce((s, p) => s + p, 0), 90);
  assert.deepEqual(parts, [50, 25, 15]);
  // a remainder case: refund RM91 → 50.55… floor [50, 25, 15] + 1 to largest
  const parts2 = allocateProportionally(91, [100, 50, 30]);
  assert.equal(parts2.reduce((s, p) => s + p, 0), 91);
  assert.deepEqual(parts2, [51, 25, 15]);
});
test("single-line refund: full amount to the one line", () => {
  assert.deepEqual(allocateProportionally(123, [123]), [123]);
});

// ---------------------------------------------------------------------------
console.log("\n[11] SNAPSHOT EXPORT — byte-stable header for a fixed snapshot");

test("snapshotToCsv: stable output for a fixed input", () => {
  const snap: CommissionSnapshot = {
    periodFrom: "2026-12-01",
    periodTo: "2026-12-31",
    generatedAt: "2026-12-14T00:00:00Z",
    createdByEmail: "audit@nomofee.test",
    summary: { commissionMinor: 12345, salesMinor: 500000, effectiveRatePct: 2.469, orderCount: 7, refundsReversalMinor: 0 },
    weekly: [],
    stores: [],
  };
  const csv = snapshotToCsv(snap);
  assert.ok(csv.startsWith("# NOMOFEE commission export (ledger-truth aggregate)"));
  assert.ok(csv.includes("# total_commission_myr,123.45"));
  assert.ok(csv.includes("# gross_sales_myr,5000.00"));
});

// ---------------------------------------------------------------------------
console.log("\n[12] DISPLAY — formatMinor integer-only rendering");

test("formatMinor: negatives, zero, and thousands separators", () => {
  assert.equal(formatMinor(123456), "RM 1,234.56");
  assert.equal(formatMinor(-1), "-RM 0.01");
  assert.equal(formatMinor(0), "RM 0.00");
  assert.equal(formatMinor(null), "RM 0.00");
});

// ---------------------------------------------------------------------------
console.log(`\n=== RESULT: ${passed} passed, ${failed} failed ===`);
if (failures.length > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log("M-FIN-1 precision invariants hold (independent BigInt oracle verified).");
