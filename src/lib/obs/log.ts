// ============================================================================
// STRUCTURED LOG SEED (G4.6 observability) — one JSON line per event.
// ----------------------------------------------------------------------------
// Zero-dep and import-safe from BOTH Next.js route modules and the bun
// mini-services (expiry-scheduler): uses ONLY `console` + `JSON` — no Next
// imports, no node: builtins. New code logs through this; the ~50 legacy
// console.* call sites are intentionally NOT refactored (out of scope/risk).
// ============================================================================

export const LOG_VERSION = 1;

export type LogLevel = "info" | "warn" | "error";

/** JSON-safe scalar/structure: Errors collapse to {message}; anything
 *  unserialisable (circular, BigInt) collapses to its String() form. */
function safeValue(v: unknown): unknown {
  try {
    if (v instanceof Error) return { message: v.message };
    JSON.stringify(v); // throws on circular refs / BigInt → fall through
    return v;
  } catch {
    return String(v);
  }
}

/** Emit ONE line: JSON.stringify({ts, level, event, ...fields}) via
 *  console.log / console.warn / console.error respectively. Never throws. */
export function logStructured(level: LogLevel, event: string, fields?: Record<string, unknown>): void {
  try {
    const entry: Record<string, unknown> = { ts: new Date().toISOString(), level, event };
    if (fields) for (const [k, v] of Object.entries(fields)) entry[k] = safeValue(v);
    const line = JSON.stringify(entry);
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  } catch {
    /* logging must never break the caller */
  }
}
