import { NextRequest } from "next/server";
import { handle, ok, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody } from "@/app/api/admin/_helpers";
import { testGithubConnection } from "@/lib/update-center/github-connection";
import type { GithubConnectionTestData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// POST /api/admin/github/connection/test — Update Center › GitHub Connection:
// run the staged live test (API reachable → PAT authentication → repository
// access → branch tip) and record it (GithubConnectionTest row + per-stage
// activity logs, written inside the lib).
//
// HISTORY: the endpoint was designed + contracted (api-contract.ts
// GithubConnectionTestData / GithubConnectionTestBody) and the UI calls it,
// but this route file was never created — the admin Test Connection button
// died on a raw 404 ("Request failed (404)") until 2026-12-25.
//
//   - capability system.github (the UI already disables the button without it)
//   - body token is OPTIONAL: absent/empty → the retained active credential
//     is tested; a newly typed PAT is validated for shape and used for THIS
//     test only (never persisted — persistence is Save & Activate's job)
//   - GitHub-side failures are CLASSIFIED outcomes (HTTP 200 with ok:false —
//     AUTH_FAILED / REPO_NOT_FOUND / ACCESS_DENIED / BRANCH_NOT_FOUND /
//     API_UNAVAILABLE / RATE_LIMITED); only malformed input throws
//     ApiError 400 CONFIG_INVALID.
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  rateLimit(req, "gh-conn-test", 20, 3600_000); // 20/hour — live GitHub-API probes
  const admin = await requireCap("system.github");
  const body = await readBody(req);

  const outcome = await testGithubConnection(body, admin.email);

  const payload: GithubConnectionTestData = {
    ...outcome,
    latestShortSha: outcome.latestSha ? outcome.latestSha.slice(0, 7) : null,
  };

  // Best-effort admin audit trail (never contains credential material — the
  // feature's own GithubConnectionLog rows carry the full per-stage detail).
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.github.connection.tested",
    entityType: "github_connection",
    entityId: "active",
    meta: {
      refId: outcome.refId,
      repo: `${body.repoOwner}/${body.repoName}`,
      branch: body.branch,
      ok: outcome.ok,
      resultCode: outcome.resultCode,
      tokenProvided: outcome.tokenProvided,
      durationMs: outcome.durationMs,
    },
  }).catch(() => undefined);

  return ok(payload);
});
