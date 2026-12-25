import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import { requireAdminReAuth } from "@/lib/mfa";

// ============================================================================
// POST /api/admin/fee-configs/[id]/log  {password, code} — per-version change
// log, unlocked ONLY by full re-auth (owner-requested 2026-12-25: "to view the
// log, must also verify the Admin password & MFA").
// ----------------------------------------------------------------------------
// Source of truth: the AdminAuditLog rows every fee-config mutation already
// writes (fee_config.create / activate / edit / remove — full before/after
// snapshots). A version's log ALSO includes the activation rows that retired
// it (before.id === this id) or that activated it (after.id === this id) —
// "v5 was activated, retiring this version" — so the timeline is complete.
// Reads are NOT written back into the log (it records changes, not views —
// same contract as /api/admin/audit-logs).
//
// Capability: commission.manage — the same capability that governs every
// other fee-config action on this surface (create/activate/amend/remove);
// viewing this console's own change log must not be MORE privileged than
// editing the fees themselves.
// ============================================================================

type LogEntry = {
  id: string;
  adminEmail: string;
  action: string;
  relation: "self" | "counterparty";
  before: unknown;
  after: unknown;
  createdAt: string;
};

function parseJsonSafe(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** id-of-interest inside an audit snapshot ({version, id} for activations). */
function snapshotId(value: unknown): string | null {
  if (value == null || typeof value !== "object") return null;
  const id = (value as Record<string, unknown>).id;
  return typeof id === "string" ? id : null;
}

export const POST = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  rateLimit(req, "fee-config-log", 20);
  const admin = await requireCap("commission.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  // ---- full re-auth: password + live TOTP (burned on success) ----
  const password = reqStr(body, "password", "Current password");
  const code = reqStr(body, "code", "Authenticator code");
  await requireAdminReAuth(admin.id, password, code);

  const target = await db.platformFeeConfig.findUnique({ where: { id } });
  if (!target) throw new ApiError(404, "NOT_FOUND", "Fee config not found");

  // Fee-config audit rows are bounded (each create/activate/edit/remove writes
  // exactly one), so the entityType scan + in-memory relevance filter is cheap
  // and keeps the per-version timeline complete.
  const rows = await db.adminAuditLog.findMany({
    where: { entityType: "platform_fee_config" },
    orderBy: { createdAt: "desc" },
    take: 500,
  });

  const entries: LogEntry[] = [];
  for (const r of rows) {
    const before = parseJsonSafe(r.beforeJson);
    const after = parseJsonSafe(r.afterJson);
    const direct = r.entityId === id;
    const beforeId = snapshotId(before);
    const afterId = snapshotId(after);
    // activation rows reference BOTH sides: after.id = activated, before.id =
    // retired. An edit/create/remove row's entityId is the version itself.
    const counterparty = r.action === "fee_config.activate" && (beforeId === id || afterId === id);
    if (!direct && !counterparty) continue;
    entries.push({
      id: r.id,
      adminEmail: r.adminEmail,
      action: r.action,
      relation: direct ? "self" : "counterparty",
      before,
      after,
      createdAt: r.createdAt.toISOString(),
    });
    if (entries.length >= 50) break;
  }

  return ok({
    version: target.version,
    name: target.name,
    entries,
  });
});
