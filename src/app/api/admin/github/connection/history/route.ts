import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import type { GithubConnectionHistoryEntry, GithubConnectionHistoryData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/github/connection/history — configuration change history
// (every activation / preserved-configuration event). Admin-only view
// (capability system.github — the feature spec lists "View configuration
// change history" under ADMIN permissions). Entries are parsed from the
// dedicated log's detailJson — repo before/after, branch before/after, token
// replaced flag; never credential material.
// ============================================================================

interface ConfigDetail {
  repo?: { before?: string; after?: string; changed?: boolean };
  branch?: { before?: string; after?: string; changed?: boolean };
  token?: { replaced?: boolean; retained?: boolean };
}

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "gh-conn-history", 30);
  await requireCap("system.github");

  let rows: Array<{
    refId: string;
    operation: string;
    status: string;
    detailJson: string | null;
    actorEmail: string | null;
    createdAt: Date;
  }> = [];
  try {
    rows = await db.githubConnectionLog.findMany({
      where: { activityType: "config" },
      orderBy: { createdAt: "desc" },
      take: 200,
      select: { refId: true, operation: true, status: true, detailJson: true, actorEmail: true, createdAt: true },
    });
  } catch {
    rows = [];
  }

  const entries: GithubConnectionHistoryEntry[] = rows.map((r) => {
    let detail: ConfigDetail = {};
    try {
      detail = JSON.parse(r.detailJson ?? "{}") as ConfigDetail;
    } catch {
      detail = {};
    }
    return {
      refId: r.refId,
      at: r.createdAt.toISOString(),
      by: r.actorEmail,
      operation: r.operation,
      repo:
        detail.repo && typeof detail.repo.before === "string" && typeof detail.repo.after === "string"
          ? {
              before: detail.repo.before,
              after: detail.repo.after,
              changed: detail.repo.changed ?? detail.repo.before !== detail.repo.after,
            }
          : null,
      branch:
        detail.branch && typeof detail.branch.before === "string" && typeof detail.branch.after === "string"
          ? {
              before: detail.branch.before,
              after: detail.branch.after,
              changed: detail.branch.changed ?? detail.branch.before !== detail.branch.after,
            }
          : null,
      tokenReplaced: typeof detail.token?.replaced === "boolean" ? detail.token.replaced : null,
      status: r.status as GithubConnectionHistoryEntry["status"],
    };
  });

  const payload: GithubConnectionHistoryData = { entries };
  return ok(payload);
});
