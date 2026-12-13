import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readHistory, writeHistory } from "@/lib/update-center/state";
import { updateCenterConfig } from "@/lib/update-center/config";
import { mergeHistoryLists, readDurableHistory, selfHealHistory } from "@/lib/update-center/durable-history";
import type { UpdateHistoryData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/history — terminal deployments (newest first,
// bounded at 50 entries). DURABLE COPY: the remote database is the source of
// truth (2026-12-13 fix — the old file-only history was wiped by every
// platform reboot, leaving "Deployment History" permanently empty). The local
// file remains a fast working copy; this route merges both and SELF-HEALS
// missing rows in either direction. Tamper-resistant audit trail ALSO lives
// in the ActivityLog (admin.update.* / system.update.* actions). Every admin
// role may read.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-history", 60);
  await requireAdmin();
  const cfg = updateCenterConfig();

  const fileEntries = readHistory();
  let dbEntries: Awaited<ReturnType<typeof readDurableHistory>> = [];
  try {
    dbEntries = await readDurableHistory(200);
    // Self-heal: persist file-only entries to the DB, and get back DB-only
    // entries that should be written into the local file copy.
    const writeBack = await selfHealHistory(fileEntries, dbEntries);
    if (writeBack.length > 0) {
      // Merge into the file WITHOUT duplicating (appendHistory semantics).
      const current = readHistory();
      const existing = new Set(current.map((h) => h.jobId));
      writeHistory([...writeBack.filter((e) => !existing.has(e.jobId)), ...current]);
    }
  } catch {
    /* DB unavailable → file-only fallback (still returns data) */
  }

  const merged = mergeHistoryLists(fileEntries, dbEntries).slice(0, 50);
  const data: UpdateHistoryData = { entries: merged, releaseRetention: cfg.releaseRetention };
  return ok(data);
});
