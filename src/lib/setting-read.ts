// ============================================================================
// SETTING READERS — typed, default-fallback reads of the Setting KV store.
// ----------------------------------------------------------------------------
// Every policy library (returns-policy, fulfilment-policy, collection-release)
// reads its knobs through here so the resolution order is uniform everywhere:
//   DB row present + parseable  → the stored value (clamped to the registry's
//                                 min/max where declared)
//   DB row absent / malformed   → the REGISTRY DEFAULT (never a naked throw —
//                                 a corrupt row must not take a policy gate
//                                 down; it falls back to the documented
//                                 default, which is also what the admin UI
//                                 shows for an absent key).
// The registry stays the single source of truth for defaults and bounds.
// ============================================================================

import { db } from "@/lib/db";
import { SETTINGS_REGISTRY, defaultJsonValue } from "@/lib/settings-registry";

/** Raw row read (null when absent). */
export async function findSettingRow(key: string): Promise<string | null> {
  const row = await db.setting.findUnique({ where: { key }, select: { valueJson: true } });
  return row?.valueJson ?? null;
}

function registryDefault(key: string): string {
  const meta = SETTINGS_REGISTRY.find((m) => m.key === key);
  return meta ? defaultJsonValue(meta.field) : "null";
}

function clampToInt(key: string, v: number): number {
  const meta = SETTINGS_REGISTRY.find((m) => m.key === key);
  if (meta && meta.field.kind === "integer" && Number.isFinite(meta.field.min) && Number.isFinite(meta.field.max)) {
    return Math.min(meta.field.max, Math.max(meta.field.min, Math.round(v)));
  }
  return Math.round(v);
}

/** Integer setting with registry-default fallback + declared clamping. */
export async function getIntSetting(key: string, fallback: number): Promise<number> {
  const raw = await findSettingRow(key);
  if (raw == null) return fallback;
  try {
    const v = JSON.parse(raw);
    if (typeof v === "number" && Number.isFinite(v)) return clampToInt(key, v);
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return clampToInt(key, Number(v));
  } catch {
    /* malformed row — fall through to the registry default */
  }
  const def = Number(JSON.parse(registryDefault(key)));
  return Number.isFinite(def) ? clampToInt(key, def) : fallback;
}

/** Boolean setting with registry-default fallback. */
export async function getBoolSetting(key: string, fallback: boolean): Promise<boolean> {
  const raw = await findSettingRow(key);
  if (raw == null) return fallback;
  try {
    const v = JSON.parse(raw);
    if (typeof v === "boolean") return v;
  } catch {
    /* malformed row — fall through */
  }
  try {
    const def = JSON.parse(registryDefault(key));
    if (typeof def === "boolean") return def;
  } catch {
    /* no registry default either */
  }
  return fallback;
}

/** JSON-array-of-strings setting (e.g. ops.holiday_dates) with fallback. */
export async function getStringListSetting(key: string, fallback: string[]): Promise<string[]> {
  const raw = await findSettingRow(key);
  const parse = (txt: string): string[] | null => {
    try {
      const v = JSON.parse(txt);
      if (Array.isArray(v)) {
        const out = v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter((s) => /^\d{4}-\d{2}-\d{2}$/.test(s));
        return out;
      }
    } catch {
      /* not JSON */
    }
    return null;
  };
  if (raw != null) {
    const parsed = parse(raw);
    if (parsed) return parsed;
  }
  try {
    const def = parse(registryDefault(key));
    if (def) return def;
  } catch {
    /* ignore */
  }
  return fallback;
}
