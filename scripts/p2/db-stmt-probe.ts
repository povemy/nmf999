// p2/db-stmt-probe.ts — inspect pg_stat_statements for the tokenized-search
// statement family (ground truth for loader executions). Read-only.
import { PrismaClient } from "@prisma/client";
const db = new PrismaClient();
const rows = await db.$queryRawUnsafe(
  `SELECT queryid::text, calls::int, rows::int, total_exec_time::float8,
          left(regexp_replace(query, E'[\\n\\r\\t ]+', ' ', 'g'), 200) AS q
   FROM pg_stat_statements
   WHERE query ILIKE '%ILIKE%$1%'
   ORDER BY calls DESC LIMIT 10`
);
console.log(JSON.stringify(rows, null, 1));
await db.$disconnect();
