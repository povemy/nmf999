/**
 * survey-lt-data-v4.ts — READ-ONLY: payout-batch context (AdminAuditLog /
 * ActivityLog / PayoutBatch state) to classify which payout runs are test
 * artifacts vs current demo data. Also tradecasm + affiliate link footprints
 * (finish v3 sections I/J with fixed field names).
 */
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(PROJECT_ROOT, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}
const db = new PrismaClient({ datasources: { db: { url: loadDotEnv().SUPABASE_DATABASE_URL } } });
const money = (m: number) => `RM ${(m / 100).toFixed(2)}`;

async function main() {
  console.log("=== A. PayoutBatch rows (all) ===");
  const batches = await db.payoutBatch.findMany({
    select: { id: true, runType: true, status: true, totalMinor: true, payoutCount: true, startedAt: true, finishedAt: true, payouts: { select: { referenceNo: true, amountMinor: true, status: true, walletId: true } } },
    orderBy: { startedAt: "asc" },
  });
  for (const b of batches) {
    console.log(`  batch ${b.id} runType=${b.runType} status=${b.status} total=${money(b.totalMinor)} n=${b.payoutCount} ${b.startedAt.toISOString()} → ${b.finishedAt?.toISOString() ?? "(open)"}`);
    for (const p of b.payouts) console.log(`    ${p.referenceNo} wallet=${p.walletId} ${money(p.amountMinor)} ${p.status}`);
  }
  const batchedIds = batches.flatMap((b) => b.payouts.map((p) => p.referenceNo));

  console.log("\n=== B. Standalone payouts (no batch) ===");
  const standalone = await db.payout.findMany({ where: { batchId: null }, select: { referenceNo: true, amountMinor: true, status: true, walletId: true, createdAt: true, sellerId: true } , orderBy: { createdAt: "asc" }});
  for (const p of standalone) console.log(`  ${p.referenceNo} wallet=${p.walletId} ${money(p.amountMinor)} ${p.status} ${p.createdAt.toISOString()}`);

  console.log("\n=== C. AdminAuditLog — payout & batch actions ===");
  const logs = await db.adminAuditLog.findMany({
    where: { OR: [{ action: { contains: "payout" } }, { action: { contains: "batch" } }] },
    select: { action: true, entityType: true, entityId: true, adminEmail: true, createdAt: true, beforeJson: true, afterJson: true },
    orderBy: { createdAt: "asc" },
  });
  for (const l of logs) {
    const brief = (l.afterJson ?? l.beforeJson ?? "").slice(0, 160);
    console.log(`  ${l.createdAt.toISOString()} ${l.adminEmail} ${l.action} ${l.entityType}:${l.entityId} ${brief}`);
  }

  console.log("\n=== D. tradecasm footprint ===");
  const tc = await db.affiliateProfile.findFirst({ where: { slug: "tradecasm-network" } });
  if (tc) {
    const links = await db.affiliateLink.count({ where: { affiliateId: tc.id } });
    const commissions = await db.affiliateCommission.count({ where: { affiliateId: tc.id } });
    const touches = await db.affiliateReferralTouch.count({ where: { affiliateId: tc.id } });
    const attr = await db.affiliateAttributionTouch.count({ where: { affiliateId: tc.id } });
    const user = await db.shopperUser.findUnique({ where: { id: tc.userId }, select: { email: true, createdAt: true, fullName: true } });
    console.log(`  profile=${tc.slug} id=${tc.id} user=${user?.email} (${user?.fullName}) created=${user?.createdAt?.toISOString()}`);
    console.log(`  links=${links} commissions=${commissions} touches=${touches} attrTouches=${attr}`);
  }

  console.log("\n=== E. Affiliate e2e-profile link/touch footprints ===");
  const profiles = await db.affiliateProfile.findMany({
    where: { user: { email: { endsWith: "@verify.nomofee.io" } } },
    select: { id: true, slug: true, userId: true },
  });
  for (const p of profiles) {
    const user = await db.shopperUser.findUnique({ where: { id: p.userId }, select: { email: true } });
    const isSeeded = user?.email === "aff-alpha@verify.nomofee.io";
    const links = await db.affiliateLink.count({ where: { affiliateId: p.id } });
    const collections = await db.affiliateCollection.count({ where: { affiliateId: p.id } });
    const collItems = await db.affiliateCollectionItem.count({ where: { collection: { affiliateId: p.id } } });
    const touches = await db.affiliateReferralTouch.count({ where: { affiliateId: p.id } });
    const attr = await db.affiliateAttributionTouch.count({ where: { affiliateId: p.id } });
    const audits = await db.affiliateSponsorAudit.count({ where: { OR: [{ toSponsorId: p.id }, { fromSponsorId: p.id }, { affiliateId: p.id }] } });
    const comms = await db.affiliateCommission.count({ where: { affiliateId: p.id } });
    const sponsorComms = await db.affiliateCommission.count({ where: { sponsorId: p.id } });
    console.log(`  ${p.slug} (${user?.email})${isSeeded ? " [SEEDED DEMO]" : ""}: links=${links} colls=${collections}/${collItems}items touches=${touches} attr=${attr} audits=${audits} comms=${comms} asSponsor=${sponsorComms}`);
  }

  console.log("\n=== F. qa.shopper / qa.browser.final / aisyah order dates (keep-check) ===");
  for (const email of ["qa.shopper@nomofee.test", "qa.browser.final@nomofee.test", "aisyah@nomofee.test"]) {
    const n = await db.order.count({ where: { customerEmail: email } });
    const dates = await db.order.findMany({ where: { customerEmail: email }, select: { createdAt: true }, orderBy: { createdAt: "asc" } });
    console.log(`  ${email}: ${n} orders (${dates[0]?.createdAt.toISOString().slice(0, 10)}..${dates[dates.length - 1]?.createdAt.toISOString().slice(0, 10)})`);
  }

  console.log("\nSurvey v4 complete (read-only).");
}

main()
  .catch((e) => { console.error("FATAL:", e); process.exitCode = 1; })
  .finally(() => db.$disconnect());
