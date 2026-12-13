import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { releaseContainment } from "@/lib/finint/containment";
import type { FinintReleaseBody, FinintReleaseData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

// ============================================================================
// POST /api/admin/finint/containments/[id]/release {note} — §4.2/§7.5.
// ----------------------------------------------------------------------------
// The ONLY operation that re-enables paused money flow, therefore:
//   • cap finance.integrity (superadmin + finance, MFA-confirmed — the cap is
//     in MFA_REQUIRED_CAPS);
//   • a mandatory justification note is recorded on the row AND in the admin
//     audit trail;
//   • only ACTIVE containments can be released (idempotent 409 otherwise);
//   • the watchdog NEVER auto-releases — an overdue deadline only escalates.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("finance.integrity");
  const { id } = await ctx.params;

  const body = (await req.json().catch(() => ({}))) as FinintReleaseBody;
  const note = (body.note ?? "").trim();
  if (note.length < 4) throw new ApiError(400, "VALIDATION", "A release justification is required (the audit trail records it)");
  if (note.length > 500) throw new ApiError(400, "VALIDATION", "note is limited to 500 characters");

  const before = await db.finContainment.findUnique({ where: { id } });
  if (!before) throw new ApiError(404, "NOT_FOUND", "Containment not found");
  if (before.status !== "active") {
    throw new ApiError(409, "ALREADY_RELEASED", `Containment is ${before.status} — nothing to release`);
  }

  const released = await releaseContainment(id, admin.email, note);
  if (!released) throw new ApiError(409, "ALREADY_RELEASED", "Containment was released concurrently");

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "finint.containment.release",
    entityType: "fin_containment",
    entityId: id,
    before: { status: before.status, scopeType: before.scopeType, scopeId: before.scopeId, ruleCode: before.ruleCode },
    after: { status: "released", releasedBy: admin.email, note },
  });

  const payload: FinintReleaseData = {
    id: released.id,
    status: released.status,
    releasedAt: released.releasedAt ? released.releasedAt.toISOString() : new Date().toISOString(),
    releasedBy: released.releasedBy ?? admin.email,
    releaseNote: released.releaseNote ?? note,
  };
  return ok(payload);
});
