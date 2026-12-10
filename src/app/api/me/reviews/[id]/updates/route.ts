import { db } from "@/lib/db";
import { handle, ok, ApiError, logActivity } from "@/lib/api";
import { requireShopper } from "@/lib/auth";
import { rateLimit } from "@/lib/rate-limit";
import { MAX_REVIEW_UPDATES, REVIEW_LIMITS, reviewsSchemaReady, stripControlChars } from "@/lib/reviews";
import { detectReviewSubmissionThreat } from "@/lib/review-text";
import type { ReviewUpdateBody, ReviewUpdateData } from "@/lib/types/api-contract";

export const dynamic = "force-dynamic";

const UPDATE_LOG_ACTION = "shopper.review.updated";

// POST /api/me/reviews/[id]/updates — append an UPDATE to MY PUBLISHED review.
//
// Update rules (replaces post-publish "edit" — operator work order 2026-12-10:
// buyers read the original + the update trail, never a silent rewrite):
//   • ownership: the review must belong to the signed-in shopper (404 —
//     another shopper's review id is indistinguishable from "not found");
//   • window: only status "published" — pending reviews keep the pre-publish
//     EDIT path (fix typos before going live); rejected reviews accept
//     nothing (moderation decided they do not belong on the product);
//   • budget: at most MAX_REVIEW_UPDATES append-only updates (3), counted
//     from the rows themselves — the ActivityLog entry is audit, not ledger;
//   • rating is IMMUTABLE: updates are text-only context so the published
//     aggregate can never be re-gamed after moderation;
//   • rewards: never touched (credited once at submission, exactly-once by
//     the unique MembershipReward.reviewId constraint);
//   • unsafe content: same guard as submission/edits — updates are a
//     post-moderation submission vector, so scripts/HTML are rejected here.
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  rateLimit(req, "me-review-update", 10, 10_000); // 10 per 10s/IP — before any DB access
  const me = await requireShopper();
  if (!(await reviewsSchemaReady())) {
    throw new ApiError(503, "REVIEWS_NOT_MIGRATED", "Verified-purchase reviews await a pending database migration");
  }
  const { id } = await ctx.params;
  const raw = (await req.json().catch(() => ({}))) as ReviewUpdateBody;

  const review = await db.review.findFirst({
    where: { id, shopperId: me.id },
    select: { id: true, productId: true, status: true },
  });
  if (!review) throw new ApiError(404, "NOT_FOUND", "Review not found");

  if (review.status !== "published") {
    throw new ApiError(
      409,
      "NOT_UPDATABLE",
      review.status === "pending"
        ? "This review is still awaiting moderation — use Edit to amend it before it goes live"
        : "This review was not published, so it cannot be updated"
    );
  }

  const existing = await db.reviewUpdate.count({ where: { reviewId: review.id } });
  if (existing >= MAX_REVIEW_UPDATES) {
    throw new ApiError(409, "UPDATE_LIMIT", `A published review can be updated at most ${MAX_REVIEW_UPDATES} times`);
  }

  const body = stripControlChars(String(raw.body ?? "")).trim();
  if (body.length < 10) {
    throw new ApiError(400, "VALIDATION", "Update text must be at least 10 characters");
  }
  if (body.length > REVIEW_LIMITS.body) {
    throw new ApiError(400, "VALIDATION", `Update text must be at most ${REVIEW_LIMITS.body} characters`);
  }

  // Unsafe-content guard — same rule as submission/edits.
  const threat = detectReviewSubmissionThreat({ title: null, body });
  if (threat) {
    throw new ApiError(
      400,
      "UNSAFE_CONTENT",
      `Updates must be plain text — ${threat.pattern} are not allowed. Please remove them and submit plain text.`
    );
  }

  const update = await db.reviewUpdate.create({ data: { reviewId: review.id, body } });

  await logActivity({
    actorType: "shopper",
    actorId: me.id,
    actorLabel: me.email,
    action: UPDATE_LOG_ACTION,
    entityType: "review",
    entityId: review.id,
    meta: { updateId: update.id, updateNumber: existing + 1, productId: review.productId },
  });

  const payload: ReviewUpdateData = {
    id: update.id,
    createdAt: update.createdAt.toISOString(),
    updatesRemaining: MAX_REVIEW_UPDATES - (existing + 1),
  };
  return ok(payload);
});
