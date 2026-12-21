import { NextRequest } from "next/server";
import { handle, ok } from "@/lib/api";
import { createHash } from "node:crypto";
import { processBunnyStreamWebhook } from "@/lib/media/video/video-service";

// ============================================================================
// POST /api/webhooks/bunny-stream — Bunny Stream event intake (Phase 2C spec
// §13). SECURITY MODEL (the spec's fallback posture, since Bunny Stream
// webhooks carry no cryptographic signature of their own):
//   1. A shared secret is required on EVERY event (X-Webhook-Secret header,
//      constant-time digest comparison — never an early-exit string compare).
//   2. The library id must match the configured library exactly.
//   3. The video GUID must be REGISTERED locally — unknown GUIDs are rejected.
//   4. NO state transition happens on the event body alone: the video is
//      re-fetched through the authenticated Bunny API before any change.
//   5. Idempotency: the StreamWebhookEvent ledger keys every accepted event;
//      re-deliveries (Bunny re-emits after re-encoding) collapse to
//      "duplicate" instead of re-processing.
// REJECTED events are also ledgered (with no payloads beyond the digest) —
// observability without retention of provider bodies.
// ============================================================================

export const POST = handle(async (req: NextRequest) => {
  const raw = await req.text();
  const bodyDigest = createHash("sha256").update(raw).digest("hex");

  // Bunny Stream's documented webhook header set (WebhookId / WebhookName /
  // WebhookData / WebhookTimestamp); the DATA payload is parsed but only for
  // guid extraction — the provider API remains the state authority.
  const videoGuid =
    req.headers.get("webhookvideoid") ??
    (() => {
      try {
        const parsed = JSON.parse(raw) as { VideoGuid?: unknown; videoGuid?: unknown; guid?: unknown; webhookData?: { guid?: unknown } | string };
        const inner = typeof parsed.webhookData === "string" ? (JSON.parse(parsed.webhookData) as { guid?: unknown }) : parsed.webhookData;
        return String(parsed.VideoGuid ?? parsed.videoGuid ?? parsed.guid ?? inner?.guid ?? "") || null;
      } catch {
        return null;
      }
    })();

  const outcome = await processBunnyStreamWebhook({
    libraryId: req.headers.get("webhooklibraryid"),
    videoGuid: videoGuid && videoGuid.length > 0 ? videoGuid : null,
    eventName: req.headers.get("webhookname"),
    webhookId: req.headers.get("webhookid"),
    bodyDigest,
    receivedSecret: req.headers.get("x-webhook-secret"),
  });

  if (outcome.kind === "rejected") {
    // 200 with the verdict — Bunny retries 5xx forever; a rejected event is
    // a DECISION, not a failure.
    return ok({ result: "rejected", reason: outcome.reason });
  }
  return ok({ result: outcome.kind, videoStatus: outcome.kind === "processed" ? outcome.videoStatus : undefined });
});
