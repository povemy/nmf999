import { NextRequest } from "next/server";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireCap, requireAdmin } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody } from "@/app/api/admin/_helpers";
import { db } from "@/lib/db";
import {
  latestTest,
  resolveActiveConnection,
  saveAndActivateConnection,
  syncActiveConnectionIntoConfig,
} from "@/lib/update-center/github-connection";
import { readDeploymentState } from "@/lib/update-center/state";
import type { GithubConnectionData, GithubConnectionSaveData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// /api/admin/github/connection — the Update Center's OWN deployment-pipeline
// GitHub connection ("GitHub Connection" tab). Separate from the AI IDE's
// GitHub integration; nothing here touches it.
//
//   GET  — view (every admin role incl. moderator: status + non-sensitive
//          repo info; NO token material, only the constant-length mask).
//   PUT  — Save & Activate (capability system.github: superadmin/ops only).
//          Guards live in lib/update-center/github-connection.ts:
//          validation → no running deployment → typed repository-switch
//          confirmation → fresh successful EXACTLY-matching test → single-row
//          persist + activation + mirror retirement + config-change logging.
// ============================================================================

export const GET = handle(async (req: NextRequest) => {
  rateLimit(req, "gh-conn-view", 30);
  const admin = await requireAdmin(); // moderator may VIEW (feature spec §6)
  void admin;

  const active = await syncActiveConnectionIntoConfig();
  const test = await latestTest();

  const state = readDeploymentState();
  const deploymentActive = !!state && !["succeeded", "failed", "failed_rolled_back", "rollback_failed", "cancelled"].includes(state.status);

  let lastConfigUpdate: GithubConnectionData["lastConfigUpdate"] = null;
  if (active.source === "database") {
    try {
      const row = await db.githubConnection.findUnique({ where: { id: "active" } });
      if (row) {
        lastConfigUpdate = { at: row.updatedAt.toISOString(), by: row.updatedBy, source: "database" };
      }
    } catch {
      /* best-effort */
    }
  }

  const status: GithubConnectionData["status"] = !test ? "untested" : test.ok ? "connected" : "error";

  const payload: GithubConnectionData = {
    source: active.source,
    status,
    repoOwner: active.repoOwner,
    repoName: active.repoName,
    branch: active.branch,
    authMethod: active.githubToken ? "personal_access_token" : "public",
    tokenMasked: "••••••••••••••••",
    lastTest: test
      ? {
          refId: test.refId,
          at: test.at,
          ok: test.ok,
          resultCode: test.resultCode,
          latestSha: test.latestSha,
          repoOwner: test.repoOwner,
          repoName: test.repoName,
          branch: test.branch,
          testedBy: test.testedBy,
        }
      : null,
    lastConfigUpdate,
    deploymentActive,
  };
  return ok(payload);
});

export const PUT = handle(async (req: NextRequest) => {
  rateLimit(req, "gh-conn-save", 6, 3600_000); // 6/hour — credential changes
  const admin = await requireCap("system.github");
  const body = await readBody(req);

  // resolveActiveConnection inside saveAndActivate reads the previous state;
  // guard + persist + activation all live in the lib (single writer path).
  const result = await saveAndActivateConnection(body, admin.email);

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.github.connection.activated",
    entityType: "github_connection",
    entityId: "active",
    meta: {
      repo: `${result.activated.repoOwner}/${result.activated.repoName}`,
      branch: result.activated.branch,
      tokenReplaced: result.activated.tokenReplaced,
      previousRepo: `${result.previous.repoOwner}/${result.previous.repoName}`,
      testRefId: result.testRefId,
      mirrorRetired: result.mirrorRetired,
    },
  }).catch(() => undefined);

  const payload: GithubConnectionSaveData = result;
  return ok(payload);
});
