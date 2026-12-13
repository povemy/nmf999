/**
 * backfill-deployment-history.ts — ONE-TIME recovery (2026-12-13).
 *
 * CONTEXT: the Update Center stored deployment history ONLY in
 * <deployment-root>/state/update-history.json — OUTSIDE the project tree.
 * The platform's reboot/restore wipes everything outside the project, so the
 * file (and with it the entire Admin "Deployment History") was destroyed on
 * every reboot. The remote DB survived and every deployment terminal outcome
 * was ALSO recorded in ActivityLog as `system.update.<status>` rows
 * (entityType=deployment, meta carries jobId/targetSha/previousSha/...).
 *
 * This script reconstructs UpdateDeployment rows from those audit rows (plus
 * admin.update.acknowledged rows for acknowledgement timestamps) so the
 * history reappears immediately. Idempotent: existing rows are refreshed,
 * never duplicated.
 *
 * Run: bun scripts/backfill-deployment-history.ts [--dry-run]
 */
import { PrismaClient } from "@prisma/client";

const db = new PrismaClient();
const dryRun = process.argv.includes("--dry-run");

/** Terminal runner audit actions → history status values. */
const TERMINAL_ACTIONS = new Set([
  "system.update.succeeded",
  "system.update.failed",
  "system.update.failed_rolled_back",
  "system.update.rollback_failed",
  "system.update.cancelled",
]);

interface TerminalMeta {
  jobId?: string;
  targetSha?: string;
  previousSha?: string | null;
  failureStage?: string | null;
  reason?: string | null;
  rollback?: string | null;
  safeMode?: boolean | null;
}

function parseMeta<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  // 1. All terminal deployment outcomes, oldest → newest.
  const terminalRows = await db.activityLog.findMany({
    where: { action: { in: [...TERMINAL_ACTIONS] } },
    orderBy: { createdAt: "asc" },
  });

  // 2. Acknowledgement timestamps per jobId (admin.update.acknowledged).
  const ackRows = await db.activityLog.findMany({
    where: { action: "admin.update.acknowledged", entityType: "deployment" },
    orderBy: { createdAt: "asc" },
  });
  const ackByJob = new Map<string, Date>();
  for (const r of ackRows) {
    if (r.entityId && !ackByJob.has(r.entityId)) ackByJob.set(r.entityId, r.createdAt);
  }

  // 3. Build one entry per jobId (latest terminal row wins).
  const byJob = new Map<string, { row: (typeof terminalRows)[number]; meta: TerminalMeta }>();
  for (const r of terminalRows) {
    const meta = parseMeta<TerminalMeta>(r.metaJson) ?? {};
    const jobId = meta.jobId ?? r.entityId ?? "";
    if (!jobId) continue;
    byJob.set(jobId, { row: r, meta }); // asc order → last write wins
  }

  const existing = new Set(
    (await db.updateDeployment.findMany({ select: { jobId: true } })).map((r) => r.jobId)
  );

  let created = 0;
  let refreshed = 0;
  for (const [jobId, { row, meta }] of byJob) {
    const status = row.action.replace("system.update.", "");
    const targetSha = meta.targetSha ?? "";
    if (!/^[0-9a-f]{40}$/i.test(targetSha)) {
      console.log(`skip ${jobId}: unusable targetSha (${targetSha || "missing"})`);
      continue;
    }
    const completedAt = row.createdAt;
    const acknowledgedAt = ackByJob.get(jobId) ?? null;
    const entryJson = JSON.stringify({
      jobId,
      status,
      targetSha,
      targetShortSha: targetSha.slice(0, 7),
      previousSha: meta.previousSha ?? null,
      installedSha: status === "succeeded" ? targetSha : null,
      startedAt: null, // not recorded in the audit trail — honestly absent
      completedAt: completedAt.toISOString(),
      durationMs: null,
      failureStage: meta.failureStage ?? null,
      failureReason: meta.reason ?? null,
      rollbackStatus: meta.rollback ?? "none",
      restoredSha: null,
      commitCount: 0, // changelog snapshot not preserved in audit rows
      safeMode: meta.safeMode === true,
      acknowledgedAt: acknowledgedAt?.toISOString() ?? null,
    });

    if (dryRun) {
      console.log(`[dry-run] ${existing.has(jobId) ? "refresh" : "create"} ${jobId} status=${status} target=${targetSha.slice(0, 7)}`);
      continue;
    }

    const data = {
      jobId,
      status,
      targetSha,
      previousSha: meta.previousSha ?? null,
      installedSha: status === "succeeded" ? targetSha : null,
      startedAt: null,
      completedAt,
      durationMs: null,
      failureStage: meta.failureStage ?? null,
      failureReason: meta.reason ?? null,
      rollbackStatus: meta.rollback ?? "none",
      restoredSha: null,
      commitCount: 0,
      safeMode: meta.safeMode === true,
      acknowledgedAt,
      entryJson,
      source: "backfill",
    };
    await db.updateDeployment.upsert({
      where: { jobId },
      create: data,
      update: existing.has(jobId) ? { acknowledgedAt: data.acknowledgedAt ?? undefined } : data,
    });
    if (existing.has(jobId)) refreshed++;
    else created++;
    console.log(`${existing.has(jobId) ? "refreshed" : "created"} ${jobId} status=${status} target=${targetSha.slice(0, 7)}`);
  }

  console.log(`\nbackfill complete: ${created} created, ${refreshed} refreshed, ${dryRun ? "(dry-run)" : "committed"}`);
}

main()
  .catch((e) => {
    console.error("BACKFILL FAILED", e?.message ?? e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
