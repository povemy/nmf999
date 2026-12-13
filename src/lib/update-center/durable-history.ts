/**
 * update-center/durable-history.ts — DATABASE-backed deployment history
 * (2026-12-13 fix for "Deployment history always empty after server re-run").
 *
 * WHY THIS EXISTS
 *   The Update Center previously stored deployment history ONLY in
 *   <deployment-root>/state/update-history.json — a file OUTSIDE the project
 *   tree. This sandbox platform reboots/restores the machine periodically
 *   (observed 2026-12-13 07:40 UTC) and everything outside the restored
 *   project tree is WIPED, so the history file was destroyed on every
 *   reboot and the Admin UI showed an empty "Deployment History".
 *
 *   The remote PostgreSQL database SURVIVES reboots. It therefore becomes
 *   the durable source of truth:
 *     • the detached runner upserts a row at every terminal outcome
 *       (scripts/update-deploy-runner.ts::finish + crash handler);
 *     • the acknowledge route mirrors acknowledgedAt;
 *     • the history API merges DB rows with the local file copy and
 *       SELF-HEALS both directions (missing rows are inserted).
 *
 *   The local file is kept as a fast working copy — never again the only
 *   copy. Merge rule per jobId: an acknowledged entry beats an
 *   unacknowledged one; otherwise the file copy (live runner output) wins.
 *
 * Best-effort semantics: every DB operation here is wrapped so a database
 * hiccup can never break the Update Center UI — it falls back to the file.
 */
import { db } from "@/lib/db";
import type { UpdateHistoryEntry } from "@/lib/types/api-contract";
import { historyEntryToDbRow, historyRowUpsertPayload, isTerminal } from "./state";

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function toDate(iso: string | null | undefined): Date | null {
  if (!iso || typeof iso !== "string" || !ISO_RE.test(iso)) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** DB row → history entry (parses the JSON snapshot; falls back to columns). */
export function rowToEntry(row: {
  entryJson: string;
  jobId: string;
  status: string;
  targetSha: string;
  previousSha: string | null;
  installedSha: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  durationMs: number | null;
  failureStage: string | null;
  failureReason: string | null;
  rollbackStatus: string;
  restoredSha: string | null;
  commitCount: number;
  safeMode: boolean;
  acknowledgedAt: Date | null;
}): UpdateHistoryEntry {
  try {
    const parsed = JSON.parse(row.entryJson) as UpdateHistoryEntry;
    if (parsed && typeof parsed.jobId === "string") {
      // The DB acknowledgedAt is authoritative (acknowledge route updates it).
      return row.acknowledgedAt && !parsed.acknowledgedAt
        ? { ...parsed, acknowledgedAt: row.acknowledgedAt.toISOString() }
        : parsed;
    }
  } catch {
    /* corrupt snapshot → rebuild from columns */
  }
  return {
    jobId: row.jobId,
    status: row.status as UpdateHistoryEntry["status"],
    targetSha: row.targetSha,
    targetShortSha: row.targetSha.slice(0, 7),
    previousSha: row.previousSha,
    installedSha: row.installedSha,
    startedAt: row.startedAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    durationMs: row.durationMs,
    failureStage: (row.failureStage ?? null) as UpdateHistoryEntry["failureStage"],
    failureReason: row.failureReason,
    rollbackStatus: (row.rollbackStatus ?? "none") as UpdateHistoryEntry["rollbackStatus"],
    restoredSha: row.restoredSha,
    commitCount: row.commitCount ?? 0,
    safeMode: row.safeMode,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
  };
}

/** Upsert one history entry into the DB (best-effort, never throws).
 *  `source` records which writer produced the row. */
export async function persistDeploymentEntry(entry: UpdateHistoryEntry, source: string): Promise<boolean> {
  try {
    const payload = historyRowUpsertPayload(historyEntryToDbRow(entry, source));
    await db.updateDeployment.upsert(payload);
    return true;
  } catch {
    return false;
  }
}

/** Read durable history from the DB (newest first). Best-effort: [] on error. */
export async function readDurableHistory(limit = 200): Promise<UpdateHistoryEntry[]> {
  try {
    const rows = await db.updateDeployment.findMany({
      orderBy: [{ completedAt: { sort: "desc", nulls: "last" } }, { createdAt: "desc" }],
      take: limit,
    });
    return rows.map(rowToEntry);
  } catch {
    return [];
  }
}

/** Merge the local file copy with the durable DB copy (dedupe by jobId).
 *  Acknowledged beats unacknowledged; otherwise the file (live runner
 *  output) wins. Result is newest-first. */
export function mergeHistoryLists(fileEntries: UpdateHistoryEntry[], dbEntries: UpdateHistoryEntry[]): UpdateHistoryEntry[] {
  const byJob = new Map<string, UpdateHistoryEntry>();
  for (const e of dbEntries) byJob.set(e.jobId, e);
  for (const e of fileEntries) {
    const existing = byJob.get(e.jobId);
    if (!existing) {
      byJob.set(e.jobId, e);
      continue;
    }
    // Prefer the acknowledged copy; else prefer the file copy.
    if (existing.acknowledgedAt && !e.acknowledgedAt) continue; // keep DB (acknowledged)
    byJob.set(e.jobId, e); // file copy wins
  }
  const ts = (e: UpdateHistoryEntry) => new Date(e.completedAt ?? e.startedAt ?? 0).getTime() || 0;
  return [...byJob.values()].sort((a, b) => ts(b) - ts(a));
}

/** Self-heal pass used by the history API (never throws):
 *  1. file entries missing from the DB (or with a newer acknowledgement)
 *     → persist to the DB (source "selfheal");
 *  2. DB-only entries → handed back so the CALLER writes them into the local
 *     file copy (the caller owns writeHistory to avoid a circular import
 *     with state.ts). Returns the DB-only entries worth writing back. */
export async function selfHealHistory(
  fileEntries: UpdateHistoryEntry[],
  dbEntries: UpdateHistoryEntry[]
): Promise<UpdateHistoryEntry[]> {
  const dbByJob = new Map(dbEntries.map((e) => [e.jobId, e]));
  const fileByJob = new Map(fileEntries.map((e) => [e.jobId, e]));
  const missingInDb = fileEntries.filter((e) => {
    const row = dbByJob.get(e.jobId);
    if (!row) return true;
    // Terminal entries with new acknowledgement on the file side → refresh.
    return !!e.acknowledgedAt && !row.acknowledgedAt;
  });
  await Promise.all(missingInDb.map((e) => persistDeploymentEntry(e, "selfheal")));

  return dbEntries.filter((e) => {
    const local = fileByJob.get(e.jobId);
    if (!local) return true;
    return !!e.acknowledgedAt && !local.acknowledgedAt;
  });
}

/** Mark a job acknowledged in the DB (best-effort). Returns true when the
 *  row exists and was updated (or was already acknowledged); false when no
 *  such job is recorded — callers use that for a 404. */
export async function acknowledgeDeploymentInDb(jobId: string, acknowledgedAt: string): Promise<boolean> {
  try {
    const row = await db.updateDeployment.findUnique({ where: { jobId } });
    if (!row) return false;
    if (row.acknowledgedAt) return true; // already acknowledged — idempotent
    const entry = rowToEntry(row);
    await db.updateDeployment.update({
      where: { jobId },
      data: {
        acknowledgedAt: toDate(acknowledgedAt) ?? new Date(),
        entryJson: JSON.stringify({ ...entry, acknowledgedAt }),
        source: "acknowledge",
      },
    });
    return true;
  } catch {
    /* best-effort — the file copy remains the fallback */
    return true; // do NOT 404 on a transient DB error
  }
}

/** True when the entry is a terminal deployment outcome worth persisting. */
export function isPersistableOutcome(entry: UpdateHistoryEntry): boolean {
  return typeof entry.jobId === "string" && entry.jobId.length > 0 && isTerminal(entry.status);
}
