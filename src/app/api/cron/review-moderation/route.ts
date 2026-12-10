import { db } from "@/lib/db";
import { handle, ok } from "@/lib/api";
import { assertCronAuth } from "@/lib/cron-auth";
import { recomputeProductRating } from "@/lib/reviews";
import { toJson, parseJson } from "@/lib/json";
import type {
  ReviewModerationOutcome,
  ReviewModerationStatusData,
  ReviewModerationThrottledData,
} from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

// ============================================================================
// REVIEW MODERATION TICK (cron) — auto-approve after a 2-day SLA.
// ----------------------------------------------------------------------------
// Operator work order: submitted reviews auto-approve 2 days after
// submission unless a moderator decides sooner. This rail makes the admin
// queue a SLA-backed safety net instead of a hard gate:
//
//   • pending reviews older than AUTO_APPROVE_AFTER_HOURS (48) are published
//     with the SAME one-way transition semantics as the admin approve action
//     (conditional updateMany on status:"pending" — idempotent against
//     double-ticks and a moderator decision landing mid-sweep);
//   • the sweep is RETROACTIVE by construction: the candidate filter is
//     createdAt-based, so every legacy pending review older than the window
//     publishes on the first tick after deploy (explicit operator ask);
//   • product rating aggregates are recomputed per affected product via the
//     shared recomputeProductRating() — published-only invariant intact;
//   • membership rewards are NOT touched (reversal is a fraud action that
//     only the human rejection path takes);
//   • unsafe-content risk is bounded: every submission already passed the
//     detectReviewSubmissionThreat guard before it could enter pending.
//
// Durable-tick pattern shared with the other rails: every run records its
// outcome in Setting `cron.review_moderation.last`; cron-auth guarded
// (fail-closed in production, timing-safe secret).
// ============================================================================

const LAST_RUN_KEY = "cron.review_moderation.last";
const AUTO_APPROVE_AFTER_HOURS = 48; // operator policy: 2 days
const BATCH = 200; // reviews per tick — the backlog drains across ticks
const THROTTLE_MS = 20_000; // scheduler cadence is 30s

export const POST = handle(async (req: Request) => {
  const auth = assertCronAuth(req);

  // In-process throttle (globalThis — Turbopack duplicates module instances).
  const g = globalThis as Record<string, unknown>;
  const last = typeof g.__reviewModerationAt === "number" ? g.__reviewModerationAt : 0;
  const now = Date.now();
  if (now - last < THROTTLE_MS) {
    const throttled: ReviewModerationThrottledData = { throttled: true, skippedForMs: THROTTLE_MS - (now - last), auth: auth.mode };
    return ok(throttled);
  }
  g.__reviewModerationAt = now;

  const t0 = performance.now();
  const cutoff = new Date(now - AUTO_APPROVE_AFTER_HOURS * 3_600_000);

  // Candidates first (so recompute knows the affected products even when the
  // conditional flip races a concurrent moderator decision).
  const stale = await db.review.findMany({
    where: { status: "pending", createdAt: { lte: cutoff } },
    select: { id: true, productId: true },
    take: BATCH,
    orderBy: { createdAt: "asc" },
  });

  let published = 0;
  const errors: string[] = [];
  const productIds = new Set<string>(stale.map((r) => r.productId));

  if (stale.length > 0) {
    // One-way, idempotent-safe flip — mirrors the admin approve action.
    const res = await db.review.updateMany({
      where: { id: { in: stale.map((r) => r.id) }, status: "pending" },
      data: { status: "published" },
    });
    published = res.count;
  }

  // Recompute rating aggregates for every affected product (once per product,
  // even when several of its reviews published in this batch).
  let productsRecomputed = 0;
  for (const productId of productIds) {
    try {
      await recomputeProductRating(productId);
      productsRecomputed++;
    } catch (e) {
      errors.push(`recompute:${productId}:${e instanceof Error ? e.message.slice(0, 80) : String(e).slice(0, 80)}`);
    }
  }

  const backlogPending = await db.review.count({ where: { status: "pending" } });

  const payload: ReviewModerationOutcome = {
    ranAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - t0),
    autoApprove: { candidates: stale.length, published, cutoff: cutoff.toISOString() },
    productsRecomputed,
    backlogPending,
    errors: errors.slice(0, 10),
    auth: auth.mode,
  };
  await db.setting.upsert({
    where: { key: LAST_RUN_KEY },
    create: {
      key: LAST_RUN_KEY,
      valueJson: toJson(payload),
      description: "Review moderation tick — auto-approve pending reviews after the 2-day SLA (last run outcome)",
    },
    update: { valueJson: toJson(payload) },
  });

  return ok(payload);
});

// GET — operator observability without triggering a tick (cron-auth guarded).
export const GET = handle(async (req: Request) => {
  assertCronAuth(req);
  const row = await db.setting.findUnique({ where: { key: LAST_RUN_KEY } });
  const pendingBacklog = await db.review.count({ where: { status: "pending" } });
  const status: ReviewModerationStatusData = {
    lastRun: parseJson<ReviewModerationOutcome | null>(row?.valueJson ?? null, null),
    pendingBacklog,
    autoApproveAfterHours: AUTO_APPROVE_AFTER_HOURS,
  };
  return ok(status);
});
