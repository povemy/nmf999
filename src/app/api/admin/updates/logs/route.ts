import { NextRequest } from "next/server";
import { handle, ok, ApiError } from "@/lib/api";
import { requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readJobLog } from "@/lib/update-center/deploy";
import { logUnlockExpiry } from "@/lib/update-center/log-gate";
import { readDeploymentState } from "@/lib/update-center/state";
import type { UpdateLogsData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// GET /api/admin/updates/logs?jobId=<id|latest> — sanitized deployment log.
// SECURITY (two independent layers):
//   1. MFA GATE — the log is only served to admins holding a LIVE unlock
//      grant (POST /api/admin/updates/logs/unlock: password + TOTP, 15-min
//      TTL, file-backed in the deployment root). Without a grant this
//      returns 403 MFA_REQUIRED — the contents are NEVER shipped to the
//      client, locked or not (the UI lock is cosmetic only; this is the
//      enforcement).
//   2. PATH SAFETY — jobId must match the server-generated pattern
//      (job-[a-z0-9-]+); it is NEVER a path — the reader resolves it inside
//      the deployment root's logs/ directory and scrubs credentials/absolute
//      paths from every line. No client-controlled filesystem path exists
//      anywhere in this endpoint.
export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "uc-logs", 60);
  const admin = await requireAdmin();
  const unlockedUntil = logUnlockExpiry(admin.id);
  if (!unlockedUntil) {
    throw new ApiError(
      403,
      "MFA_REQUIRED",
      "Admin MFA verification required — unlock the deployment log with your authenticator (POST /api/admin/updates/logs/unlock)."
    );
  }
  const jobId = (new URL(req.url).searchParams.get("jobId") ?? "").trim();
  if (!jobId) throw new ApiError(400, "JOB_ID_REQUIRED", "jobId query parameter is required (or 'latest')");

  const resolved = jobId === "latest" ? (readDeploymentState()?.jobId ?? null) : jobId;
  if (!resolved) throw new ApiError(404, "NO_DEPLOYMENT", "No deployment job exists yet");
  const log = readJobLog(resolved, 1000);
  if (!log) throw new ApiError(404, "LOG_NOT_FOUND", "No log found for that deployment job");
  const data: UpdateLogsData = { jobId: resolved, lines: log.lines, truncated: log.truncated, unlockedUntil };
  return ok(data);
});
