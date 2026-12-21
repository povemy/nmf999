import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import type { FinintFindingDetailData, FinintInvestigateBody, FinintInvestigateData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

function parseJson(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return { unparsed: json.slice(0, 400) };
  }
}

// ============================================================================
// GET /api/admin/finint/findings/[id] — §7.3 "opening an incident shows its
// complete evidence and financial timeline" + §7.4 transaction investigation.
// ----------------------------------------------------------------------------
// Assembles: the full evidence document (append-only history), the lifecycle
// timeline (detected → re-seen → escalated → assigned → contained/released →
// resolved) and the LEDGER transactions touching the subject (the §7.4 trace:
// every money movement related to this incident, bounded to 20).
// RBAC (§7.5): finance.integrity.
// ============================================================================
export const GET = handle(async (_req: NextRequest, ctx: Ctx) => {
  await requireCap("finance.integrity");
  const { id } = await ctx.params;

  const f = await db.finFinding.findUnique({
    where: { id },
    include: { containments: { orderBy: { createdAt: "desc" } } },
  });
  if (!f) throw new ApiError(404, "NOT_FOUND", "Finding not found");

  // §7.4 — the ledger slice touching this subject (bounded; read-only).
  // Wallet subjects trace via lines.walletId; every other subject traces via
  // the denormalized ref (txn.refId OR line.refId) — catches T1/T5/T3/T8 and
  // any corrective posting referencing the subject regardless of refType.
  // Lines are included so the UI can render the from → to money movement
  // (amounts, accounts, hold availability) in plain language instead of raw
  // transaction codes. The stored JSON shape is untouched — this is a read-
  // time enrichment only.
  const ledgerTxns = await db.ledgerTransaction.findMany({
    where:
      f.subjectType === "wallet"
        ? { lines: { some: { walletId: f.subjectId } } }
        : { OR: [{ refId: f.subjectId }, { lines: { some: { refId: f.subjectId } } }] },
    orderBy: { occurredAt: "desc" },
    take: 20,
    include: { lines: true },
  });

  // Each timeline entry carries a stable `kind` so the UI never has to parse
  // the human sentence; the sentence stays as fallback. detail remains the
  // small structured object recorded at read time (or a plain note string).
  const timeline: FinintFindingDetailData["timeline"] = [
    { at: f.firstSeenAt.toISOString(), actor: "watchdog", action: "detected", kind: "detected", detail: { code: f.code, severity: f.severity, scanId: f.scanId } },
    ...f.escalatedAt ? [{ at: f.escalatedAt.toISOString(), actor: "watchdog", action: "escalated (review deadline passed — severity raised to critical)", kind: "escalated" }] : [],
    ...f.assignedAt && f.assignedTo ? [{ at: f.assignedAt.toISOString(), actor: f.assignedTo, action: "assigned (investigation owner)", kind: "assigned" }] : [],
    ...f.containments.flatMap((c) => [
      { at: c.createdAt.toISOString(), actor: c.createdBy, action: `containment ${c.scopeType} ACTIVE`, kind: "containment_active", scope: c.scopeType, detail: { ruleCode: c.ruleCode, reason: c.reason, reviewDueAt: c.reviewDueAt.toISOString() } },
      ...c.releasedAt ? [{ at: c.releasedAt.toISOString(), actor: c.releasedBy ?? "unknown", action: "containment RELEASED", kind: "containment_released", scope: c.scopeType, detail: c.releaseNote ?? undefined }] : [],
    ]),
    ...f.resolvedAt ? [{ at: f.resolvedAt.toISOString(), actor: f.resolvedBy ?? "unknown", action: `resolved (${f.status})`, kind: "resolved", status: f.status, detail: f.resolutionNote ?? undefined }] : [],
  ].sort((a, b) => (a.at < b.at ? -1 : 1));

  const payload: FinintFindingDetailData = {
    id: f.id,
    scanId: f.scanId,
    code: f.code,
    severity: f.severity,
    pillar: f.pillar,
    title: f.title,
    subjectType: f.subjectType,
    subjectId: f.subjectId,
    subjectLabel: f.subjectLabel,
    expectedMinor: f.expectedMinor,
    actualMinor: f.actualMinor,
    amountAtRiskMinor: f.amountAtRiskMinor,
    status: f.status,
    occurrenceCount: f.occurrenceCount,
    assignedTo: f.assignedTo,
    assignedAt: f.assignedAt ? f.assignedAt.toISOString() : null,
    firstSeenAt: f.firstSeenAt.toISOString(),
    lastSeenAt: f.lastSeenAt.toISOString(),
    resolvedAt: f.resolvedAt ? f.resolvedAt.toISOString() : null,
    resolvedBy: f.resolvedBy,
    resolutionNote: f.resolutionNote,
    escalatedAt: f.escalatedAt ? f.escalatedAt.toISOString() : null,
    evidence: parseJson(f.evidenceJson),
    timeline,
    containments: f.containments.map((c) => ({
      id: c.id,
      scopeType: c.scopeType,
      scopeId: c.scopeId,
      scopeLabel: c.scopeLabel,
      ruleCode: c.ruleCode,
      reason: c.reason,
      status: c.status,
      reviewDueAt: c.reviewDueAt.toISOString(),
      amountAtRiskMinor: c.amountAtRiskMinor,
      createdBy: c.createdBy,
      releasedAt: c.releasedAt ? c.releasedAt.toISOString() : null,
      releasedBy: c.releasedBy,
      releaseNote: c.releaseNote,
    })),
    ledgerTxns: ledgerTxns.map((t) => {
      // Total movement = sum of debit lines (identically the credit sum —
      // the double-entry invariant the watchdog verifies on every scan).
      const debitMinor = t.lines
        .filter((l) => l.direction === "debit")
        .reduce((s, l) => s + l.amountMinor, 0);
      return {
        id: t.id,
        txnType: t.txnType,
        refType: t.refType,
        refId: t.refId,
        description: t.description,
        occurredAt: t.occurredAt ? t.occurredAt.toISOString() : null,
        reasonCode: t.reasonCode,
        amountMinor: debitMinor,
        lines: t.lines.map((l) => ({
          accountCode: l.accountCode,
          direction: l.direction,
          amountMinor: l.amountMinor,
          walletId: l.walletId,
          availableAt: l.availableAt ? l.availableAt.toISOString() : null,
          memo: l.memo,
        })),
      };
    }),
  };
  return ok(payload);
});

// ============================================================================
// POST /api/admin/finint/findings/[id] — §7.5 investigate action (audited).
// ----------------------------------------------------------------------------
//   assign          {note: <admin email taking the investigation>}
//   resolve         {note: justification, REQUIRED}
//   false_positive  {note: justification, REQUIRED}
// Escalation stays automated-only (the watchdog bumps severity on overdue
// containments; severity is never silently lowered while open).
// A resolve/false_positive does NOT release any containment — containment
// release is its own deliberate, separately-audited operation.
// ============================================================================
export const POST = handle(async (req: NextRequest, ctx: Ctx) => {
  const admin = await requireCap("finance.integrity");
  const { id } = await ctx.params;

  const body = (await req.json().catch(() => ({}))) as FinintInvestigateBody;
  const note = (body.note ?? "").trim();

  const f = await db.finFinding.findUnique({ where: { id } });
  if (!f) throw new ApiError(404, "NOT_FOUND", "Finding not found");
  if (f.status === "resolved" || f.status === "false_positive") {
    throw new ApiError(409, "ALREADY_CLOSED", `Finding is already ${f.status}`);
  }

  const actedAt = new Date();
  if (body.action === "assign") {
    if (!note || note.length > 200 || !note.includes("@")) {
      throw new ApiError(400, "VALIDATION", "assign requires note = the admin email taking the investigation");
    }
    await db.finFinding.update({
      where: { id },
      data: { assignedTo: note, assignedAt: actedAt },
    });
  } else if (body.action === "resolve" || body.action === "false_positive") {
    if (note.length < 4) {
      throw new ApiError(400, "VALIDATION", `${body.action} requires a justification note (the audit trail records it)`);
    }
    if (note.length > 500) throw new ApiError(400, "VALIDATION", "note is limited to 500 characters");
    await db.finFinding.update({
      where: { id },
      data: {
        status: body.action === "resolve" ? "resolved" : "false_positive",
        resolvedAt: actedAt,
        resolvedBy: admin.email,
        resolutionNote: note,
      },
    });
  } else {
    throw new ApiError(400, "VALIDATION", "action must be assign | resolve | false_positive");
  }

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: `finint.finding.${body.action}`,
    entityType: "fin_finding",
    entityId: id,
    before: { status: f.status, severity: f.severity, assignedTo: f.assignedTo },
    after: { status: body.action === "assign" ? f.status : body.action, note },
  });

  const fresh = await db.finFinding.findUnique({ where: { id } });
  const payload: FinintInvestigateData = {
    id,
    status: fresh?.status ?? f.status,
    assignedTo: fresh?.assignedTo ?? null,
    resolvedBy: fresh?.resolvedBy ?? null,
    resolutionNote: fresh?.resolutionNote ?? null,
    actedAt: actedAt.toISOString(),
  };
  return ok(payload);
});
