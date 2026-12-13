import { NextRequest } from "next/server";
import { handle, ok, ApiError, notify, auditAdmin, logActivity } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { SellerDomainVerifiedData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// POST /api/admin/domains/[id]/verify — admin-side domain re-verification
// (RBAC sellers.approve — the store-management tier). 3-stage audit fix
// (R1-D): the admin Stores console's re-verify button has called this path
// with an explicit "degrade gracefully" fallback since it was built — the
// route never existed, so every click was a guaranteed 404 + misleading
// toast. Mirrors the seller surface's sandbox verify semantics (DNS check
// passes instantly in the sandbox), globally scoped for admins with full
// audit trail.
export const POST = handle(async (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => {
  const admin = await requireCap("sellers.approve");
  const { id } = await ctx.params;

  const record = await db.storeDomain.findUnique({ where: { id } });
  if (!record) throw new ApiError(404, "NOT_FOUND", "Domain not found");

  const updated = await db.storeDomain.update({
    where: { id: record.id },
    data: {
      status: "active",
      sslStatus: "issued",
      lastCheckedAt: new Date(),
      errorReason: null,
    },
  });

  // Store owner notification (best-effort — the store's seller, if resolvable).
  const storeSeller = await db.store.findUnique({
    where: { id: record.storeId },
    select: { name: true, seller: { select: { email: true } } },
  });
  if (storeSeller?.seller?.email) {
    await notify({
      event: "domain.verified",
      channel: "email",
      recipient: storeSeller.seller.email,
      subject: `Domain ${record.domain} re-verified (admin) — SSL issued`,
    }).catch(() => undefined);
  }

  await logActivity({
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    action: "admin.domain.verified",
    entityType: "store_domain",
    entityId: record.id,
    meta: { domain: record.domain, storeId: record.storeId },
  });
  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "admin.domain.verify",
    entityType: "store_domain",
    entityId: record.id,
    before: { status: record.status, sslStatus: record.sslStatus },
    after: { status: updated.status, sslStatus: updated.sslStatus },
  });

  const payload: SellerDomainVerifiedData = {
    id: updated.id,
    storeId: updated.storeId,
    domain: updated.domain,
    mode: updated.mode,
    status: updated.status,
    sslStatus: updated.sslStatus,
    isPrimary: updated.isPrimary,
    lastCheckedAt: updated.lastCheckedAt!.toISOString(),
    errorReason: updated.errorReason,
    createdAt: updated.createdAt.toISOString(),
    updatedAt: updated.updatedAt.toISOString(),
  };

  return ok(payload);
});
