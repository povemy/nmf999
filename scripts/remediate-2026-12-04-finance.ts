/**
 * remediate-2026-12-04-finance.ts — one-off operator remediation for the two
 * finance incidents reported 2026-12-04 (full report: docs/finance/2026-12-04-finance-audit.md).
 *
 * INCIDENT 1 — "Mock payment shows Not found on the payment gateway sandbox
 * modal" (production preview, NODE_ENV=production):
 *   Setting `psp.mock.enabled` was never written for this deployment, so the
 *   fail-closed production gates (F-13) denied the mock rails: every simulate
 *   button answered 404 "Not found". The code half of the fix (the provider-
 *   sandbox gate in webhooks/payments/process.ts honouring mockPspAllowed())
 *   landed alongside this script; this script performs the documented
 *   operator opt-in for this DEMO deployment: write the Setting row = true.
 *
 * INCIDENT 2 — "Configured fixed RM1 commission per checkout, still charged
 *   percentage (stated 8%)":
 *   The saved config (2026-10-23) was defaultPercent=0.5 + minCommissionMinor
 *   =100 — a FLOOR, not a flat fee — and seeded scoped rates sat ABOVE the
 *   global default in the M09 precedence chain (Beauty 9%, Fashion 10%,
 *   Electronics 6%, F&B 5% category rates + a Glow Theory seller-scope
 *   override row at 10%), so e.g. a Beauty order was charged 9% (RM 14.31)
 *   regardless of the RM1 floor. This script honours the operator's stated
 *   intent — a flat RM 1.00 platform commission per order:
 *     • CommissionSetting: defaultPercent 0.5 → 0, fixedFeeMinor 0 → 100,
 *       minCommissionMinor 100 → 0 (a floor and a fixed fee STACK — RM 2 —
 *       if both are set; the fixed fee alone is the flat RM1).
 *     • Category.commissionPercent → NULL for the four seeded demo rates, so
 *       the global default (the flat fee) resolves for every product.
 *     • Delete the seeded seller-scope CommissionOverride row (10%) so no
 *       seller percentage override beats the flat fee.
 *   ByteBazaar's holdDaysOverride=10 is a PAYOUT HOLD, not a commission rate —
 *   deliberately untouched. The lapsed "Merdeka F&B Fee Holiday" (ended
 *   2026-10-27) is inactive and only waives the (now zero) percent part —
 *   left as historical data.
 *
 * Every mutation writes the same AdminAuditLog + ActivityLog rows the admin
 * API writes (auditAdmin shape), attributed to the superadmin with the
 * remediation note — the trail stays honest even though this ran as a script.
 *
 * Idempotent: re-running is a no-op (upserts + conditional updates).
 * Usage: bun scripts/remediate-2026-12-04-finance.ts [--dry-run]
 */
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DRY_RUN = process.argv.includes("--dry-run");

function loadDotEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const p = join(PROJECT_ROOT, ".env");
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const db = new PrismaClient({ datasources: { db: { url: loadDotEnv().SUPABASE_DATABASE_URL } } });

const NOTE = "2026-12-04 finance remediation (operator-directed): flat RM1 platform commission per order + sandbox mock-PSP opt-in for the demo preview deployment. See docs/finance/2026-12-04-finance-audit.md";

async function audit(action: string, entityType: string, entityId: string, before: unknown, after: unknown) {
  const admin = await db.adminUser.findUnique({ where: { email: "admin@nomofee.io" } });
  if (!admin) throw new Error("superadmin account not found");
  await db.adminAuditLog.create({
    data: {
      adminId: admin.id,
      adminEmail: admin.email,
      action,
      entityType,
      entityId,
      beforeJson: before != null ? JSON.stringify(before) : null,
      afterJson: after != null ? JSON.stringify(after) : null,
    },
  });
  await db.activityLog.create({
    data: {
      actorType: "admin",
      actorId: admin.id,
      actorLabel: admin.email,
      action,
      entityType,
      entityId,
      metaJson: JSON.stringify({ note: NOTE, after }),
    },
  });
}

async function main(): Promise<number> {
  // ---------------------------------------------------------------- 1. psp.mock.enabled
  const mockBefore = await db.setting.findUnique({ where: { key: "psp.mock.enabled" } });
  if (!mockBefore || mockBefore.valueJson !== "true") {
    if (DRY_RUN) {
      console.log("[dry-run] would upsert Setting psp.mock.enabled = true");
    } else {
      await db.setting.upsert({
        where: { key: "psp.mock.enabled" },
        create: { key: "psp.mock.enabled", valueJson: "true", description: "Sandbox mock payment rails (opt-in for demo deployments)" },
        update: { valueJson: "true" },
      });
      await audit("setting.update", "setting", "psp.mock.enabled", { valueJson: mockBefore?.valueJson ?? null }, { valueJson: "true" });
      console.log("✓ Setting psp.mock.enabled = true (sandbox mock rails opted in for this demo deployment)");
    }
  } else {
    console.log("• psp.mock.enabled already true — skip");
  }

  // ---------------------------------------------------------------- 2. CommissionSetting → flat RM1
  const cs = await db.commissionSetting.findUnique({ where: { id: 1 } });
  if (!cs) throw new Error("CommissionSetting row 1 missing");
  const target = { defaultPercent: 0, fixedFeeMinor: 100, minCommissionMinor: 0 };
  const needsChange = cs.defaultPercent !== 0 || cs.fixedFeeMinor !== 100 || cs.minCommissionMinor !== 0;
  if (needsChange) {
    if (DRY_RUN) {
      console.log(`[dry-run] would update CommissionSetting 1: {defaultPercent:${cs.defaultPercent},fixedFeeMinor:${cs.fixedFeeMinor},minCommissionMinor:${cs.minCommissionMinor}} →`, target);
    } else {
      await db.commissionSetting.update({ where: { id: 1 }, data: target });
      await audit("commission.settings.update", "commission_settings", "1",
        { defaultPercent: cs.defaultPercent, fixedFeeMinor: cs.fixedFeeMinor, minCommissionMinor: cs.minCommissionMinor },
        { ...target, note: "flat RM1 per order (0% + RM1 fixed fee, floor cleared to avoid stacking)" });
      console.log(`✓ CommissionSetting: ${cs.defaultPercent}% / fixed ${cs.fixedFeeMinor} / min ${cs.minCommissionMinor} → 0% / fixed 100 (RM1) / min 0`);
    }
  } else {
    console.log("• CommissionSetting already flat RM1 — skip");
  }

  // ---------------------------------------------------------------- 3. category demo rates → null
  const cats = await db.category.findMany({ where: { commissionPercent: { not: null } } });
  for (const c of cats) {
    if (DRY_RUN) {
      console.log(`[dry-run] would clear category rate: ${c.name} (${c.commissionPercent}%)`);
      continue;
    }
    await db.category.update({ where: { id: c.id }, data: { commissionPercent: null } });
    await audit("category.commission.clear", "category", c.id, { commissionPercent: c.commissionPercent }, { commissionPercent: null });
    console.log(`✓ Category rate cleared: ${c.name} (${c.commissionPercent}% → null)`);
  }

  // ---------------------------------------------------------------- 4. seller-scope commission override rows → delete
  const overrides = await db.commissionOverride.findMany({ where: { percent: { not: null } } });
  for (const o of overrides) {
    if (DRY_RUN) {
      console.log(`[dry-run] would delete CommissionOverride ${o.id} (scope=${o.scope}, percent=${o.percent})`);
      continue;
    }
    await db.commissionOverride.delete({ where: { id: o.id } });
    await audit("commission.override.delete", "commission_override", o.id,
      { scope: o.scope, percent: o.percent, fixedFeeMinor: o.fixedFeeMinor, holdDays: o.holdDays }, null);
    console.log(`✓ CommissionOverride deleted: ${o.id} (scope=${o.scope}, percent=${o.percent}%)`);
  }

  console.log(DRY_RUN ? "\n[dry-run] no changes written" : "\nDone. Effective commission is now a flat RM 1.00 per seller order (0% + RM1 fixed fee); mock PSP rails are enabled for this deployment.");
  return 0;
}

main()
  .catch((e) => {
    console.error("FATAL:", e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
