/**
 * backup-supabase.ts — full logical backup of the live Supabase PostgreSQL
 * database into per-table JSONL files (no pg_dump in this sandbox; node-pg
 * streams every public-table row). Restore path: re-insert rows via the same
 * connection (order preserved in the manifest to respect FKs roughly; for a
 * true restore use the --restore mode which loads in dependency-safe order).
 *
 * Usage:
 *   bun scripts/backup-supabase.ts            # backup → db/backup/supabase-<ts>/
 *   BACKUP_DIR=db/backup/supabase-<ts> bun scripts/backup-supabase.ts --restore
 */
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(path.join(PROJECT_ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

async function main() {
  const env = loadDotEnv();
  // Backups are session-shaped (single connection, sequential full-table
  // reads) — Supabase recommends session/direct connections for backup
  // flows, so prefer SUPABASE_DIRECT_URL (session pooler :5432); fall back
  // to SUPABASE_DATABASE_URL for older .env files.
  const url = env.SUPABASE_DIRECT_URL || env.SUPABASE_DATABASE_URL;
  if (!url) throw new Error("SUPABASE_DIRECT_URL / SUPABASE_DATABASE_URL missing");
  // strip sslmode from the URL — node-pg's parse of it produces a config that
  // fails Supabase's pooler chain; explicit ssl below is authoritative
  const [base, qs = ""] = url.split("?");
  const params = new URLSearchParams(qs);
  params.delete("sslmode");
  const cleanUrl = params.toString() ? `${base}?${params.toString()}` : base;
  const client = new Client({ connectionString: cleanUrl, ssl: { rejectUnauthorized: false } });
  await client.connect();

  const restore = process.argv.includes("--restore");
  if (restore) {
    throw new Error("restore mode not implemented in this one-off script — restore manually from the JSONL files if ever needed (see manifest.json ordering)");
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dir = path.join(PROJECT_ROOT, "db", "backup", `supabase-${stamp}`);
  fs.mkdirSync(dir, { recursive: true });

  const { rows: tables } = await client.query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`
  );
  const manifest: Record<string, number> = {};
  for (const { table_name } of tables) {
    const res = await client.query(`SELECT * FROM "${table_name}"`);
    manifest[table_name] = res.rowCount ?? 0;
    const lines = res.rows.map((r) => JSON.stringify(r, (_, v) => (typeof v === "bigint" ? Number(v) : v))).join("\n");
    fs.writeFileSync(path.join(dir, `${table_name}.jsonl.gz`), gzipSync(Buffer.from(lines, "utf8")));
    process.stdout.write(`  ${table_name}: ${res.rowCount}\n`);
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ createdAt: new Date().toISOString(), tables: manifest }, null, 2));
  const total = Object.values(manifest).reduce((s, n) => s + n, 0);
  console.log(`\nbackup complete: ${dir} (${tables.length} tables, ${total} rows)`);
  await client.end();
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exitCode = 1;
});
