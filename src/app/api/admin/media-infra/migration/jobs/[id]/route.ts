import { NextRequest } from "next/server";
import { handle, ok, ApiError, getPagination } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { db } from "@/lib/db";
import { toJobRow, jobItems } from "@/lib/media/migration";
import { ensureMigrationWorker } from "@/lib/media/migration-runner";
import type { MediaInfraMigrationJobDetailData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/migration/jobs/[id] — job detail + paged items.
// ----------------------------------------------------------------------------
// Read-only progress view: job aggregates (source/destination, counts, bytes,
// progress %, rollback window/status) plus server-side PAGINATED items with
// per-item checksums, attempts, failures and rewrite counts. Status filter:
// ?itemStatus=. Also nudges the worker awake (a restarted server resumes
// queued jobs the first time an admin looks at them).
// ============================================================================

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle(async (req: NextRequest, ctx: Ctx) => {
  rateLimit(req, "media-migration-job-detail", 240);
  await requireAdmin();

  const { id: jobId } = await ctx.params;
  const itemStatus = (req.nextUrl.searchParams.get("itemStatus") ?? "all").trim();

  const job = await db.storageMigrationJob.findUnique({ where: { id: jobId } });
  if (!job) throw new ApiError(404, "NOT_FOUND", "Migration job not found");

  // A read re-arms the worker (crash-resume without waiting for the next
  // mutation — idempotent no-op when the loop is already running).
  if (job.status === "queued" || job.status === "running") ensureMigrationWorker();

  const page = getPagination(req.nextUrl, 50);
  const { items, total } = await jobItems(jobId, { skip: page.skip, take: page.take }, itemStatus);

  const data: MediaInfraMigrationJobDetailData = {
    job: toJobRow(job),
    items,
    meta: { page: Math.floor(page.skip / Math.max(1, page.take)) + 1, size: page.take, total },
  };
  return ok(data);
});
