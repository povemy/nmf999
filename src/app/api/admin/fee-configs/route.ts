import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, okPaged, ApiError, auditAdmin } from "@/lib/api";
import { requireAdmin, requireCap } from "@/lib/auth";
import { readBody, reqStr, optNum, str } from "@/app/api/admin/_helpers";
import { toJson } from "@/lib/json";
import { invalidatePlatformFeeConfigCache, validateStages, type FeeStage } from "@/lib/platform-fee";

// ============================================================================
// PROGRESSIVE PLATFORM PRICING — versioned fee configs (2026-12-05 refactor).
// GET  /api/admin/fee-configs        — version history (requireAdmin)
// POST /api/admin/fee-configs        — create a new version (commission.manage)
// Activation is a SEPARATE, audited step (POST /[id]/activate): versions are
// immutable once created; pricing changes are always NEW versions so every
// historical order keeps the configuration it was priced under.
// ============================================================================

function parseStagesInput(raw: unknown): FeeStage[] {
  if (!Array.isArray(raw)) throw new ApiError(400, "VALIDATION", "stages must be an array of {uptoMinor, percent}");
  return raw.map((s) => {
    const o = (s ?? {}) as Record<string, unknown>;
    const upto = o.uptoMinor;
    const percent = Number(o.percent);
    return {
      uptoMinor: upto == null ? null : Math.round(Number(upto)),
      percent,
    };
  });
}

export const GET = handle(async (req: NextRequest) => {
  await requireAdmin();
  const rows = await db.platformFeeConfig.findMany({
    orderBy: { version: "desc" },
  });
  return ok({
    configs: rows.map((r) => ({
      id: r.id,
      version: r.version,
      name: r.name,
      stages: JSON.parse(r.stagesJson) as FeeStage[],
      minFeeMinor: r.minFeeMinor,
      isActive: r.isActive,
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo,
      createdByEmail: r.createdByEmail,
      note: r.note,
      createdAt: r.createdAt,
    })),
    // aggregate: which version priced which orders (reporting trace)
    ordersByVersion: await db.order
      .groupBy({
        by: ["feeConfigVersion"],
        where: { feeConfigVersion: { not: null } },
        _count: { _all: true },
      })
      .then((gs) => gs.map((g) => ({ version: g.feeConfigVersion, orderCount: g._count._all }))),
  });
});

export const POST = handle(async (req: NextRequest) => {
  const admin = await requireCap("commission.manage");
  const body = await readBody(req);

  const name = reqStr(body, "name");
  const stages = parseStagesInput(body.stages);
  const minFeeMinor = Math.round(optNum(body, "minFeeMinor") ?? 100);
  const note = str(body, "note") ?? null;

  const check = validateStages(stages);
  if (!check.ok) throw new ApiError(400, "VALIDATION", check.error ?? "Invalid stages");
  if (minFeeMinor < 0 || minFeeMinor > 100_000) throw new ApiError(400, "VALIDATION", "minFeeMinor must be 0–RM1,000");

  // next version number
  const last = await db.platformFeeConfig.findFirst({ orderBy: { version: "desc" }, select: { version: true } });
  const version = (last?.version ?? 0) + 1;

  const created = await db.platformFeeConfig.create({
    data: {
      version,
      name,
      stagesJson: toJson(stages),
      minFeeMinor,
      isActive: false,
      createdByEmail: admin.email,
      note,
    },
  });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fee_config.create",
    entityType: "platform_fee_config",
    entityId: created.id,
    after: { version, name, stages, minFeeMinor, note },
  });
  invalidatePlatformFeeConfigCache();
  return ok({ id: created.id, version: created.version });
});

void okPaged;
