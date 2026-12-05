import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { handle, ok, ApiError, auditAdmin, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { readBody, str } from "@/app/api/admin/_helpers";

// PATCH /api/admin/fraud-reports/[id] (disputes.manage) — investigate/update
// a fraud case: {status: "investigating"|"resolved"|"dismissed", findings?, assignedEmail?}
// Enforcement actions against accounts (suspend/terminate) use the existing
// seller-management endpoints; this endpoint records the investigation.
export const PATCH = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("disputes.manage");
  const { id } = await ctx.params;
  const body = await readBody(req);

  const existing = await db.fraudReport.findUnique({ where: { id } });
  if (!existing) throw new ApiError(404, "NOT_FOUND", "Fraud report not found");

  const status = str(body, "status");
  if (status != null && !["investigating", "resolved", "dismissed"].includes(status)) {
    throw new ApiError(400, "VALIDATION", "status must be investigating | resolved | dismissed");
  }
  const findings = str(body, "findings");
  const assignedEmail = str(body, "assignedEmail");

  const data: Record<string, unknown> = {};
  if (status) data.status = status;
  if (findings != null) data.findings = findings;
  if (assignedEmail != null) data.assignedEmail = assignedEmail;
  if (status === "resolved" || status === "dismissed") data.resolvedAt = new Date();

  await db.fraudReport.update({ where: { id }, data });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "fraud_report.update",
    entityType: "fraud_report",
    entityId: id,
    before: { status: existing.status, findings: existing.findings },
    after: data,
  });
  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "fraud_report.update",
    entityType: "fraud_report",
    entityId: id,
    meta: data,
  });
  return ok({ id });
});
