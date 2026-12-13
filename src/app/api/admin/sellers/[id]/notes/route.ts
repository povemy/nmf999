import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireAdmin, requireAnyCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { readBody, reqStr } from "@/app/api/admin/_helpers";
import type { AdminSellerNoteBody, AdminSellerNoteRow } from "@/lib/types/api-contract";

type Ctx = { params: Promise<{ id: string }> };

// GET /api/admin/sellers/[id]/notes
export const GET = handle(async (req: NextRequest, ctx: Ctx) => {
  // 3-stage audit fix (R1-B6): money/PII financial read was on bare requireAdmin
  // (any admin role incl. moderator) — inconsistent with the cap matrix tiering
  // set by /api/admin/export (reports.export) for the same data class. Tiered to
  // the money-cap family: ops/finance/superadmin pass, moderator is blocked.
  await requireAnyCap("sellers.approve", "refunds.manage", "disputes.manage", "payouts.manage");
  const { id } = await ctx.params;
  const notes = await db.sellerNote.findMany({ where: { sellerId: id }, orderBy: { createdAt: "desc" } });
  const payload: AdminSellerNoteRow[] = notes.map((n) => ({ ...n, createdAt: n.createdAt.toISOString() }));
  return ok(payload);
});

// POST /api/admin/sellers/[id]/notes {body}
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireAdmin(); // POST keeps full-admin auth (author identity needed)
  await requireAnyCap("sellers.approve", "refunds.manage", "disputes.manage", "payouts.manage");
  const { id } = await ctx.params;
  const payload = (await readBody(req)) as AdminSellerNoteBody & Record<string, unknown>;
  const text = reqStr(payload, "body", "body");

  // PHASE 2.3 select hygiene (C2.7): existence check — id-only select keeps
  // the un-migrated Seller.emailVerifiedAt out of the query.
  const seller = await db.seller.findUnique({ where: { id }, select: { id: true } });
  if (!seller) throw new ApiError(404, "NOT_FOUND", "Seller not found");

  const note = await db.sellerNote.create({ data: { sellerId: id, author: admin.name, body: text } });
  const noteRow: AdminSellerNoteRow = { ...note, createdAt: note.createdAt.toISOString() };

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "seller.note.add",
    entityType: "seller",
    entityId: id,
    after: { noteId: note.id, body: text },
  });

  return ok(noteRow);
});
