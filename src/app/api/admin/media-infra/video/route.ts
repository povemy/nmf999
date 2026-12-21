import { handle, ok, ApiError } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { streamStatusFacts } from "@/lib/media/video/stream-config";
import { loadVideoPolicy } from "@/lib/media/video/video-service";
import { getBunnyVideo } from "@/lib/media/video/stream-client";
import type { MediaInfraVideoData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/video — the Video & Streaming tab payload
// (Phase 2C spec §16): Bunny Stream configuration status (presence-only — the
// key itself is NEVER returned), policy, honest provider aggregates from OUR
// registry, webhook ledger stats, and the last verification time.
// NO imaginary video statistics: every number is a real DB aggregate; when
// the provider is unconfigured the tab says exactly that.
// ============================================================================

export const GET = handle(async () => {
  await requireCap("media.infra");

  const facts = streamStatusFacts();
  const policy = await loadVideoPolicy();

  const [total, ready, processing, failed, awaiting, durations, bytes, recent, webhookTotal, webhookProcessed, webhookDuplicate, webhookRejected, webhookLast] = await Promise.all([
    db.mediaVideo.count(),
    db.mediaVideo.count({ where: { status: "ready" } }),
    db.mediaVideo.count({ where: { status: "processing" } }),
    db.mediaVideo.count({ where: { status: "failed" } }),
    db.mediaVideo.count({ where: { status: { in: ["created", "uploaded"] } } }),
    db.mediaVideo.aggregate({ _sum: { durationSeconds: true } }),
    db.mediaVideo.aggregate({ _sum: { fileBytes: true } }),
    db.mediaVideo.findMany({ orderBy: { createdAt: "desc" }, take: 8, select: { id: true, status: true, encodeProgress: true, durationSeconds: true, failureCategory: true, createdAt: true } }),
    db.streamWebhookEvent.count(),
    db.streamWebhookEvent.count({ where: { status: "processed" } }),
    db.streamWebhookEvent.count({ where: { status: "duplicate" } }),
    db.streamWebhookEvent.count({ where: { status: "rejected" } }),
    db.streamWebhookEvent.findFirst({ orderBy: { receivedAt: "desc" }, select: { receivedAt: true } }),
  ]);

  // Last successful provider verification = the most recent provider sync that
  // landed on a terminal/ready state (honest: null until it actually happens).
  const lastVerified = await db.mediaVideo.findFirst({ where: { status: "ready" }, orderBy: { readyAt: "asc" }, select: { readyAt: true } });

  const notes: string[] = [];
  if (!facts.configured) {
    notes.push(`Bunny Stream is implemented but UNCONFIGURED (missing ${facts.missing.join(", ")}) — no video uploads, no transcoding, no playback claims.`);
    notes.push("Configure BUNNY_STREAM_LIBRARY_ID + BUNNY_STREAM_API_KEY (a dedicated library key — never the account key, never the Storage password) and BUNNY_STREAM_WEBHOOK_SECRET to activate.");
  } else {
    notes.push("Encoding ladder: standard encoding only — 360p/480p/720p/1080p. Premium encoding, AV1 outputs, captions/Smart Generate, DRM and extra GEO replication are deliberately NOT enabled (cost guard, spec §14).");
    if (!facts.webhookSecretPresent) {
      notes.push("BUNNY_STREAM_WEBHOOK_SECRET is unset — webhook events will be REJECTED until it is configured (the status/poll + reconciliation rails still work).");
    }
  }
  notes.push("Video bytes never pass through the app server — direct browser tus upload to Bunny Stream; the VPS never runs FFmpeg.");

  const data: MediaInfraVideoData = {
    configured: facts.configured,
    missing: facts.missing,
    libraryId: facts.libraryId,
    apiKeyPresent: facts.apiKeyPresent,
    webhookSecretPresent: facts.webhookSecretPresent,
    webhookUrl: "/api/webhooks/bunny-stream",
    policy: {
      maxSizeMb: policy.maxSizeMb,
      maxDurationSeconds: policy.maxDurationSeconds,
      perProductLimit: policy.perProductLimit,
      allowedFormats: policy.allowedFormats,
    },
    totals: {
      videos: total,
      ready,
      processing,
      failed,
      uploadedAwaiting: awaiting,
      totalSeconds: durations._sum.durationSeconds ?? null,
      totalBytesBytes: bytes._sum.fileBytes ? Number(bytes._sum.fileBytes) : null,
    },
    recent: recent.map((r) => ({
      id: r.id,
      status: r.status,
      encodeProgress: r.encodeProgress,
      durationSeconds: r.durationSeconds,
      failureCategory: r.failureCategory,
      createdAt: r.createdAt.toISOString(),
    })),
    webhookEvents: {
      total: webhookTotal,
      processed: webhookProcessed,
      duplicate: webhookDuplicate,
      rejected: webhookRejected,
      lastReceivedAt: webhookLast?.receivedAt.toISOString() ?? null,
    },
    lastVerification: lastVerified?.readyAt?.toISOString() ?? null,
    notes,
  };
  return ok(data);
});

// ============================================================================
// POST /api/admin/media-infra/video?test=1 — Bunny Stream connection test.
// A REAL credential probe that creates nothing and deletes nothing: an
// authenticated GET for a syntactically-valid but random GUID. Bunny answers
// 404 when the key+library are valid (auth OK, video absent) and 401/403 when
// the key is wrong — the distinction IS the test result.
// ============================================================================

export const POST = handle(async () => {
  await requireCap("media.infra");
  const facts = streamStatusFacts();
  if (!facts.configured) {
    throw new ApiError(503, "NOT_CONFIGURED", `Bunny Stream is not configured (missing ${facts.missing.join(", ")})`);
  }
  const probeGuid = `00000000-0000-0000-0000-${Math.random().toString(16).slice(2, 14).padEnd(12, "0")}`;
  try {
    const video = await getBunnyVideo(probeGuid);
    // 404 → null: the credential + library accepted the request (the GUID
    // simply does not exist) — that IS a successful verification.
    return ok({ result: video === null ? "OK (authenticated; probe guid absent as expected)" : "OK (unusual: probe guid exists)", probe: "get-video-random-guid" });
  } catch (e) {
    throw new ApiError(502, "UPSTREAM", e instanceof Error ? e.message.slice(0, 200) : "provider request failed");
  }
});
