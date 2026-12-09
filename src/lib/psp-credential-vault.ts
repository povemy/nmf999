// ============================================================================
// PSP CREDENTIAL VAULT — server-only crypto + persistence (2026-12-12)
// ----------------------------------------------------------------------------
// The storage half of the Payment Gateway → Adapter Credentials tab. The
// superadmin stages a production PSP candidate's key set here; when that
// provider's adapter implementation ships (docs/psp-readiness/
// 11-provider-integration-contract.md), it reads its secrets from THIS vault
// (decryptCredentialValues) instead of raw env vars.
//
// SECURITY MODEL (schema comment twin, prisma/schema.prisma → PspCredential):
//   • Envelope: AES-256-GCM, format "v1.<b64iv>.<b64tag>.<b64ct>" — the same
//     construction as lib/mfa.ts secret encryption, with an explicit version
//     prefix so a future key rotation can migrate envelopes by version.
//   • Key: sha256(PSP_VAULT_KEY). Production FAILS CLOSED without the env
//     (staging writes refused, 503 PSP_VAULT_NOT_CONFIGURED); outside
//     production a one-time-warned dev default keeps local flows working
//     (same contract as MFA_ENCRYPTION_KEY in lib/mfa.ts).
//   • Plaintext values NEVER leave this module's callers' server process:
//     the admin API only ever returns MASKS (fieldMaskJson), and the audit
//     trail records field KEYS only.
//   • Values are validated against lib/psp-credential-fields.ts before
//     encryption — required fields present, unknown keys dropped, length
//     capped. No free-form secret blobs.
//
// SERVER-ONLY CONVENTION (mirrors psp-adapter.ts): db is imported LAZILY
// inside async functions so Prisma never enters a client bundle. Nothing
// here imports route helpers — failures are plain Errors; HTTP concerns
// belong to routes.
// ============================================================================

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { ApiError } from "./api";
import { pspCredentialProviderMeta } from "./psp-credential-fields";

// ---------------------------------------------------------------------------
// Envelope crypto (AES-256-GCM, versioned)
// ---------------------------------------------------------------------------

const DEV_FALLBACK_KEY = "sm_psp_vault_dev_key";
const ENV_KEY_NAME = "PSP_VAULT_KEY";
let devKeyWarned = false;

function vaultKey(): Buffer {
  const envKey = process.env[ENV_KEY_NAME];
  if (envKey && envKey.trim() !== "") {
    return createHash("sha256").update(envKey, "utf8").digest();
  }
  if (process.env.NODE_ENV === "production") {
    throw new ApiError(503, "PSP_VAULT_NOT_CONFIGURED", `${ENV_KEY_NAME} is not set — staging PSP credentials is disabled. Set it (and rotate) at deploy time.`);
  }
  if (!devKeyWarned) {
    devKeyWarned = true;
    console.warn(`[psp-vault] ${ENV_KEY_NAME} not set — using the development default key. Set ${ENV_KEY_NAME} in production.`);
  }
  return createHash("sha256").update(DEV_FALLBACK_KEY, "utf8").digest();
}

/** True when the vault can encrypt in this environment (used by the API to
 *  explain a refused write BEFORE the operator typed 6 secrets). */
export function pspVaultConfigured(): boolean {
  const envKey = process.env[ENV_KEY_NAME];
  if (envKey && envKey.trim() !== "") return true;
  return process.env.NODE_ENV !== "production";
}

/** Plaintext value map → "v1.<iv>.<tag>.<ct>" (base64 segments). */
export function encryptCredentialValues(values: Record<string, string>): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", vaultKey(), iv);
  const plaintext = JSON.stringify(values);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64")}.${tag.toString("base64")}.${ct.toString("base64")}`;
}

/** Envelope → plaintext value map. Throws on tampering (GCM tag mismatch),
 *  malformed input or a rotated key — future adapters must treat a throw as
 *  "credentials unusable, re-stage them", never as blank values. */
export function decryptCredentialValues(enc: string): Record<string, string> {
  const parts = enc.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") throw new Error("malformed PSP credential ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", vaultKey(), Buffer.from(parts[1], "base64"));
  decipher.setAuthTag(Buffer.from(parts[2], "base64"));
  const pt = Buffer.concat([decipher.update(Buffer.from(parts[3], "base64")), decipher.final()]);
  const parsed = JSON.parse(pt.toString("utf8")) as Record<string, string>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("malformed PSP credential payload");
  return parsed;
}

// ---------------------------------------------------------------------------
// Masking (display hints — never the secret)
// ---------------------------------------------------------------------------

const MAX_VALUE_LEN = 512;
const MASK_MIN_PLAIN = 4;

/** "sk_live_abcd1234" → "sk_l••••1234"; short values → "••••". Reversible
 *  knowledge is capped to the first 4 and last 4 characters. */
export function maskCredentialValue(value: string): string {
  const v = value.trim();
  if (v.length <= MASK_MIN_PLAIN * 2) return "••••";
  return `${v.slice(0, 4)}••••${v.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Validation against the field registry
// ---------------------------------------------------------------------------

export type ValidatedCredentials = {
  values: Record<string, string>;
  masks: Record<string, string>;
};

/**
 * Validate + normalize a submitted field map for a provider. Throws plain
 * Error with an operator-readable message on: unknown provider, missing
 * required field, empty/oversized value. Unknown field keys are DROPPED
 * (the registry is the only way in — same anti-mass-assignment posture as
 * the settings PUT's registry-known rule, SECURITY_AUDIT F-27).
 */
export function validateCredentialValues(
  provider: string,
  submitted: Record<string, unknown>,
): ValidatedCredentials {
  const meta = pspCredentialProviderMeta(provider);
  if (!meta) throw new Error(`Unknown PSP credential provider '${provider}' — only production candidates (${meta ? "" : "stripe_my, curlec, ipay88"}) can stage credentials.`);

  const values: Record<string, string> = {};
  const masks: Record<string, string> = {};
  for (const field of meta.fields) {
    const raw = submitted[field.key];
    const v = typeof raw === "string" ? raw.trim() : "";
    if (v === "") {
      if (field.required) throw new Error(`'${field.label}' (${field.key}) is required for ${meta.label}.`);
      continue; // optional field left blank — simply not stored
    }
    if (v.length > MAX_VALUE_LEN) throw new Error(`'${field.label}' exceeds the ${MAX_VALUE_LEN}-character limit.`);
    values[field.key] = v;
    masks[field.key] = maskCredentialValue(v);
  }
  if (Object.keys(values).length === 0) throw new Error("No credential values submitted.");
  return { values, masks };
}

// ---------------------------------------------------------------------------
// Persistence (lazy Prisma — server-only)
// ---------------------------------------------------------------------------

export type StagedCredentialAdmin = { id: string; email: string };

export type PspCredentialRowDto = {
  provider: string;
  providerLabel: string;
  environment: "sandbox" | "live";
  label: string | null;
  status: "staged" | "disabled";
  masks: Record<string, string>;
  fieldKeys: string[];
  updatedByEmail: string | null;
  updatedAt: string;
};

function toDto(row: {
  provider: string;
  environment: string;
  label: string | null;
  status: string;
  fieldMaskJson: string;
  credentialsEnc: string;
  updatedByEmail: string | null;
  updatedAt: Date;
}): PspCredentialRowDto {
  let masks: Record<string, string> = {};
  try {
    masks = JSON.parse(row.fieldMaskJson) as Record<string, string>;
  } catch {
    /* corrupted mask JSON renders as empty — never fatal for a status view */
  }
  let fieldKeys: string[] = [];
  try {
    fieldKeys = Object.keys(JSON.parse(row.fieldMaskJson) as Record<string, unknown>);
  } catch {
    /* same guard as above */
  }
  const meta = pspCredentialProviderMeta(row.provider);
  return {
    provider: row.provider,
    providerLabel: meta?.label ?? row.provider,
    environment: row.environment === "live" ? "live" : "sandbox",
    label: row.label,
    status: row.status === "disabled" ? "disabled" : "staged",
    masks,
    fieldKeys,
    updatedByEmail: row.updatedByEmail,
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Masked list of every staged credential set (read path for admins). */
export async function listPspCredentialRows(): Promise<PspCredentialRowDto[]> {
  const { db } = await import("./db");
  const rows = await db.pspCredential.findMany({ orderBy: [{ provider: "asc" }, { environment: "asc" }] });
  return rows.map(toDto);
}

/** Upsert one (provider, environment) credential set. Returns the masked row. */
export async function stagePspCredential(input: {
  provider: string;
  environment: "sandbox" | "live";
  values: Record<string, unknown>;
  label?: string | null;
  admin: StagedCredentialAdmin;
}): Promise<PspCredentialRowDto> {
  const { provider, environment, admin } = input;
  const meta = pspCredentialProviderMeta(provider);
  if (!meta) throw new Error(`Unknown PSP credential provider '${provider}'.`);

  const { values, masks } = validateCredentialValues(provider, input.values);
  const credentialsEnc = encryptCredentialValues(values);
  const label = typeof input.label === "string" && input.label.trim() !== "" ? input.label.trim().slice(0, 120) : null;

  const { db } = await import("./db");
  const existing = await db.pspCredential.findUnique({
    where: { provider_environment: { provider, environment } },
  });
  const row = await db.pspCredential.upsert({
    where: { provider_environment: { provider, environment } },
    create: {
      provider,
      environment,
      label,
      credentialsEnc,
      fieldMaskJson: JSON.stringify(masks),
      status: "staged",
      createdById: admin.id,
      createdByEmail: admin.email,
      updatedById: admin.id,
      updatedByEmail: admin.email,
    },
    update: {
      label,
      credentialsEnc,
      fieldMaskJson: JSON.stringify(masks),
      status: "staged",
      updatedById: admin.id,
      updatedByEmail: admin.email,
    },
  });
  void existing; // (before/after for the audit row is derived by the caller from the DTO)
  return toDto(row);
}

/** Hard-delete one credential set (operator withdrew the keys). Returns the
 *  masked row that was removed, or null when nothing was staged. */
export async function deletePspCredential(
  provider: string,
  environment: "sandbox" | "live",
): Promise<PspCredentialRowDto | null> {
  const { db } = await import("./db");
  const existing = await db.pspCredential.findUnique({
    where: { provider_environment: { provider, environment } },
  });
  if (!existing) return null;
  await db.pspCredential.delete({ where: { id: existing.id } });
  return toDto(existing);
}

/**
 * Read the DECRYPTED values for a provider+environment — the call future
 * adapter code makes at wire-up time. Returns null when nothing is staged;
 * throws (via decryptCredentialValues) when the envelope cannot be opened.
 * Nothing in the current admin surface calls this — it exists so the adapter
 * integration has its documented single read point (grep it when wiring).
 */
export async function readStagedPspCredentials(
  provider: string,
  environment: "sandbox" | "live",
): Promise<Record<string, string> | null> {
  const { db } = await import("./db");
  const row = await db.pspCredential.findUnique({
    where: { provider_environment: { provider, environment } },
  });
  if (!row || row.status !== "staged") return null;
  return decryptCredentialValues(row.credentialsEnc);
}
