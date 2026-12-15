// p2/db-stmt-delta.ts — per-queryid pg_stat_statements diff across a burst.
// Usage: bun scripts/p2/db-stmt-delta.ts
import { PrismaClient } from "@prisma/client";
const db = new PrismaClient({ log: [] });

async function snapshot(): Promise<Map<string, number>> {
  const rows = await db.$queryRawUnsafe<{ queryid: string; calls: string }[]>(
    `SELECT queryid::text, calls::text FROM pg_stat_statements WHERE query ILIKE '%ILIKE%$1%'`
  );
  return new Map(rows.map((r) => [r.queryid, Number(r.calls)]));
}

const before = await snapshot();
const key = "p2delta" + Date.now().toString(36);
const url = `http://127.0.0.1:3000/api/market/products?search=${key}&size=10&sort=relevance`;
const t0 = performance.now();
const res = await Promise.all(Array.from({ length: 16 }, () => fetch(url).then((r) => r.status)));
console.log("burst statuses:", res.join(","));
console.log("burst wallMs:", Math.round(performance.now() - t0));
const after = await snapshot();
const deltas: string[] = [];
for (const [id, calls] of after) {
  const d = calls - (before.get(id) ?? 0);
  if (d > 0) deltas.push(`${id}: +${d} (now ${calls})`);
}
console.log("per-queryid call deltas:");
for (const d of deltas) console.log("  " + d);
await db.$disconnect();
