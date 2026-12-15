/**
 * migrate-github-conn-enc-key.ts — ONE-TIME migration (2026-12-15).
 * ----------------------------------------------------------------------------
 * Incident: the GitHub Connection PAT was sealed under the DEV-DERIVED key
 * (connectionKey() fallback used when GITHUB_CONNECTION_ENC_KEY is unset and
 * NODE_ENV≠production — the dev server / a bun script). The production-mode
 * PREVIEW server refuses to derive that key (fail closed), so the stored
 * token was unreadable in production and Update Center checks degraded to
 * token-less git fetches → "could not read Username … No such device or
 * address".
 *
 * This script provisions GITHUB_CONNECTION_ENC_KEY (random 64-hex) into .env
 * and RE-SEALS the active connection's PAT under it, so every context (dev,
 * preview/production, scripts) unseals with the same env-backed key.
 *
 * Idempotent: exits 0 with a notice when the key already exists (nothing
 * re-sealed — a key already in .env is authoritative).
 * Never prints secret material (names/lengths only).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(PROJECT_ROOT, ".env");

function log(msg: string): void {
  console.log(`[migrate-github-conn-enc-key] ${msg}`);
}

/** connectionKey() replicas — env key, else the dev-derived fallback. */
function keyFromEnv(raw: string): Buffer {
  return createHash("sha256").update(raw).digest();
}
function derivedDevKey(): Buffer {
  return createHash("sha256")
    .update(`nmofee-github-conn-key:${process.env.HOSTNAME ?? "local"}:${process.cwd()}`)
    .digest();
}

function openWith(key: Buffer, sealed: string): string | null {
  try {
    const [v, ivB64, tagB64, dataB64] = sealed.split(":");
    if (v !== "v1" || !ivB64 || !tagB64 || !dataB64) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function sealWith(key: Buffer, token: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`;
}

async function main(): Promise<number> {
  const env = readFileSync(ENV_PATH, "utf8");
  if (/^\s*GITHUB_CONNECTION_ENC_KEY\s*=/m.test(env)) {
    log("GITHUB_CONNECTION_ENC_KEY already present in .env — nothing to migrate.");
    return 0;
  }

  const newRaw = randomBytes(32).toString("hex");
  appendFileSync(ENV_PATH, `\n# GitHub Connection Manager — PAT sealing key (scripts/migrate-github-conn-enc-key.ts; also provisioned idempotently by scripts/ensure-preview-secrets.ts)\nGITHUB_CONNECTION_ENC_KEY=${newRaw}\n`);
  log("provisioned GITHUB_CONNECTION_ENC_KEY into .env (64-hex; value never printed).");
  const newKey = keyFromEnv(newRaw);

  const db = new PrismaClient();
  try {
    const row = await db.githubConnection.findUnique({ where: { id: "active" } });
    if (!row) {
      log("no active connection row — future saves will seal under the new key automatically.");
      return 0;
    }
    const token = openWith(derivedDevKey(), row.tokenCipher);
    if (!token) {
      // Not sealed under THIS dev-derived key (different HOSTNAME/cwd or an
      // older/rotated key): leave the cipher untouched — the fetch-time auth
      // hint + re-saving the connection in the UI is the recovery path.
      log("WARN: stored cipher does not open under the current dev-derived key — leave it; re-save the connection in System Update Center → GitHub Connection to re-seal.");
      return 0;
    }
    const resealed = sealWith(newKey, token);
    await db.githubConnection.update({ where: { id: "active" }, data: { tokenCipher: resealed } });
    log(`re-sealed the active connection token (${token.length} chars) under the new env key (cipher ${row.tokenCipher.length} → ${resealed.length} chars).`);
    return 0;
  } finally {
    await db.$disconnect();
  }
}

process.exit(await main());
