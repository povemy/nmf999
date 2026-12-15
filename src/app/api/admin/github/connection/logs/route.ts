import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { listConnectionLogs } from "@/lib/update-center/github-connection";
import type { GithubConnectionLogRow, GithubConnectionLogsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// GET /api/admin/github/connection/logs — connection activity log, newest
// first. Every admin role may view (feature spec §6: moderator sees
// connection test results and authorised logs). Read-only: nothing here can
// delete or modify the underlying records. Filters: ?type=test|config|api,
// ?status=success|warning|failed, ?from=ISO, ?to=ISO, ?limit=1..500.
// Rows NEVER carry token/secret material — the log writer guarantees that.
// ============================================================================

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;

function parseIso(v: string | null): Date | null {
  if (!v || !ISO_RE.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "gh-conn-logs", 60);
  await requireAdmin();
  const url = new URL(req.url);

  const type = url.searchParams.get("type");
  const status = url.searchParams.get("status");
  const from = parseIso(url.searchParams.get("from"));
  const to = parseIso(url.searchParams.get("to"));
  const limitRaw = Number(url.searchParams.get("limit") ?? 120);
  const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(Math.floor(limitRaw), 1), 500) : 120;

  const typeOk = type === null || ["test", "config", "api"].includes(type);
  const statusOk = status === null || ["success", "warning", "failed"].includes(status);

  const { rows, total } = await listConnectionLogs({
    activityType: typeOk ? type : null,
    status: statusOk ? status : null,
    from,
    to,
    limit,
  });

  const payload: GithubConnectionLogsData = {
    rows: rows.map(
      (r): GithubConnectionLogRow => ({
        id: r.id as string,
        refId: r.refId as string,
        activityType: r.activityType as GithubConnectionLogRow["activityType"],
        operation: r.operation as string,
        stage: (r.stage as string | null) ?? null,
        status: r.status as GithubConnectionLogRow["status"],
        repoOwner: (r.repoOwner as string | null) ?? null,
        repoName: (r.repoName as string | null) ?? null,
        branch: (r.branch as string | null) ?? null,
        httpStatus: (r.httpStatus as number | null) ?? null,
        errorText: (r.errorText as string | null) ?? null,
        durationMs: (r.durationMs as number | null) ?? null,
        actorEmail: (r.actorEmail as string | null) ?? null,
        createdAt: (r.createdAt as Date).toISOString(),
      })
    ),
    total,
  };
  return ok(payload);
});
