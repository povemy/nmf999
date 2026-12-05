// Money helpers — all amounts are integer minor units (cents). NEVER floats.
// Currency default: MYR (platform launches local-first, Asia/Kuala_Lumpur).

const SYMBOLS: Record<string, string> = { MYR: "RM", SGD: "S$", IDR: "Rp" };

/** Format minor units into a display string, e.g. 123456 -> "RM 1,234.56" */
export function formatMinor(minor: number | null | undefined, currency = "MYR"): string {
  const value = (minor ?? 0) / 100;
  const sym = SYMBOLS[currency] ?? currency + " ";
  const negative = value < 0;
  const abs = Math.abs(value);
  const formatted = abs.toLocaleString("en-MY", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${negative ? "-" : ""}${sym} ${formatted}`;
}

/** Parse a user-entered decimal amount string into minor units. "12.50" -> 1250 */
export function toMinor(input: string | number): number {
  const n = typeof input === "number" ? input : parseFloat(String(input) || "0");
  if (Number.isNaN(n)) return 0;
  return Math.round(n * 100);
}

/** Half-up division of positive integers: divHalfUp(250,100)=3? no -> 2.5 rounds to 3. Wait:
 * divHalfUp(250,100) = floor((500+100)/200)=3 → 250/100=2.5 → 3 (half-up). Correct. */
export function divHalfUp(a: number, b: number): number {
  if (b === 0) return 0;
  if (a >= 0) return Math.floor((a * 2 + b) / (b * 2));
  return -Math.floor((-a * 2 + b) / (b * 2));
}

/** commission = round_half_up(base * percent / 100) — M09 math.
 *  LEGACY percent-based chain only (CommissionSetting/Override/Holiday floats).
 *  The progressive platform-fee engine NEVER uses this — it works in integer
 *  basis points via rawProgressiveFeeMinor (lib/platform-fee.ts). */
export function commissionOf(base: number, percent: number): number {
  return divHalfUp(Math.round(base * percent * 100), 10000);
}

// ----------------------------------------------------------------------------
// RATE HELPERS — integer basis points (bps). 1% = 100 bps, 0.75% = 75 bps.
// ALL platform-fee rates (progressive stages, PSP estimates) are stored,
// transported and computed as INTEGER bps. Float percents exist ONLY as
// user-facing display strings produced by formatBps/formatPermille below —
// they never feed back into money math.
// ----------------------------------------------------------------------------

/** Strict percent → integer basis points for INPUT boundaries (APIs, forms).
 *  Returns null when the value cannot be represented EXACTLY as integer bps
 *  (more than 2 decimal places, negative, non-finite) — callers must reject
 *  the input rather than silently round the rate (e.g. 0.125% ≄ 13 bps). */
export function percentToBps(percent: number): number | null {
  if (!Number.isFinite(percent) || percent < 0) return null;
  const bps = Math.round(percent * 100);
  // exactness guard: Math.round must not have shifted the intended rate
  return Math.abs(bps / 100 - percent) <= 1e-9 ? bps : null;
}

/** Parse a user-typed percent STRING into integer bps ("0.75" → 75).
 *  Accepts at most 2 decimal places; returns null otherwise. */
export function percentStrToBps(input: string): number | null {
  const t = input.trim();
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  return percentToBps(Number(t));
}

/** Integer-bps → human percent label using integer math + string ops only.
 *  200 → "2%", 75 → "0.75%", 150 → "1.5%", 5 → "0.05%". */
export function formatBps(bps: number): string {
  const b = Math.max(0, Math.round(bps));
  const whole = (b - (b % 100)) / 100; // exact integer division
  const frac = b % 100;
  if (frac === 0) return `${whole}%`;
  const fracStr = frac % 10 === 0 ? `${frac / 10}` : `${frac}`.padStart(2, "0");
  return `${whole}.${fracStr}%`;
}

/** Per-mille-of-percent integer → label with exactly 3 decimals.
 *  5000 → "5.000%", 1125 → "1.125%" (RM600 order / RM6.75 fee effective rate). */
export function formatPermille(permille: number): string {
  const p = Math.max(0, Math.round(permille));
  const whole = (p - (p % 1000)) / 1000;
  const frac = p % 1000;
  return `${whole}.${String(frac).padStart(3, "0")}%`;
}

/** Allocate `amount` across `weights` proportionally, remainder cents to largest weights. */
export function allocateProportionally(amount: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0 || amount === 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((amount * w) / total));
  let remainder = amount - parts.reduce((s, p) => s + p, 0);
  const order = weights
    .map((w, i) => ({ i, w: w }))
    .sort((x, y) => y.w - x.w || x.i - y.i);
  let idx = 0;
  while (remainder > 0 && order.length > 0) {
    parts[order[idx % order.length].i] += 1;
    remainder -= 1;
    idx += 1;
  }
  return parts;
}
