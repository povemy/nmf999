// Seed the launch progressive pricing config + a scheduled 12.12 RM1 Days
// campaign (idempotent — safe to re-run).
// INTEGER CONTRACT: stage rates are INTEGER basis points (1% = 100 bps).
import { db } from "../src/lib/db";

const LAUNCH_STAGES = JSON.stringify([
  { uptoMinor: 10000, bps: 200 }, // first RM100 @ 2.00%
  { uptoMinor: 50000, bps: 100 }, // next RM400  @ 1.00%
  { uptoMinor: null, bps: 75 }, //   above RM500 @ 0.75%
]);

async function main() {
  // v1 launch config — activate if nothing active yet
  const existing = await db.platformFeeConfig.findFirst({ orderBy: { version: "desc" } });
  if (!existing) {
    const created = await db.platformFeeConfig.create({
      data: {
        version: 1,
        name: "Launch progressive pricing",
        stagesJson: LAUNCH_STAGES,
        minFeeMinor: 100,
        isActive: true,
        createdByEmail: "seed",
        note: "2% first RM100 · 1% next RM400 · 0.75% above · min RM1 per seller order",
      },
    });
    console.log("seeded PlatformFeeConfig v1 (active):", created.id);
  } else {
    console.log("PlatformFeeConfig already present:", existing.version, "isActive:", existing.isActive);
  }

  // Example scheduled campaign — 12.12 RM1 DAYS (KL time, future window)
  const hasCampaign = await db.feeCampaign.findFirst({ where: { name: { contains: "12.12" } } });
  if (!hasCampaign) {
    const c = await db.feeCampaign.create({
      data: {
        name: "RM1 Days — 12.12 Year-End Sale",
        description: "Platform fee capped at RM1 per seller order for the 12.12 sale window (Asia/Kuala_Lumpur). Payment processing charges remain separate.",
        startsAt: new Date("2026-12-12T00:00:00+08:00"),
        endsAt: new Date("2026-12-14T23:59:59+08:00"),
        timezone: "Asia/Kuala_Lumpur",
        feeCapMinor: 100,
        sellerGroup: "all",
        sellerIdsJson: "[]",
        categoryIdsJson: "[]",
        status: "scheduled",
        isActive: true,
        createdByEmail: "seed",
      },
    });
    console.log("seeded FeeCampaign (scheduled 12.12):", c.id);
  } else {
    console.log("FeeCampaign already present:", hasCampaign.name);
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
