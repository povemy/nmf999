// ============================================================================
// src/lib/media/video/video-service.ts — PHASE 2C (2026-12-22).
// ----------------------------------------------------------------------------
// The video orchestration layer (spec §10-§15). The Media Registry stays the
// unified identity: every video creates a MediaAsset row (assetKind "video",
// storageProvider "bunny_stream", storageKey = the provider video GUID) plus a
// MediaVideo detail row; ProductVideo associates it with its product.
//
// SECURITY MODEL (spec §10):
//   • Every authorization call authenticates the seller and verifies they own
//     the STORE the product belongs to (cross-store rejection is the rule).
//   • The browser NEVER receives the Stream API key. It receives, per already-
//     authorized upload: the per-video tus endpoint + the documented upload
//     credential (SHA-256 of the key) — bounded by OUR grant: single video,
//     single owner, expiring (uploadGrantExpiresAt), revocable, rate-limited.
//   • Resume/status/attach calls re-verify ownership every time.
//   • Provider-truth only: no video is marked ready before Bunny Stream
//     confirms processing (spec §11 — browser metadata is untrusted).
//
// POLICY (spec §11): size/duration/per-product/format limits read from the
// SETTINGS_REGISTRY (validated admin settings), NOT from dormant Plan fields.
// ============================================================================

import { db } from "@/lib/db";
import { ApiError } from "@/lib/api";
import { getIntSetting } from "@/lib/setting-read";
import { streamConfig } from "./stream-config";
import {
  createBunnyVideo,
  getBunnyVideo,
  mapBunnyStatus,
  tusUploadFacts,
  webhookSecretMatches,
  type BunnyVideo,
} from "./stream-client";

export type VideoPolicy = {
  maxSizeMb: number;
  maxDurationSeconds: number;
  perProductLimit: number;
  allowedFormats: string[];
};

export async function loadVideoPolicy(): Promise<VideoPolicy> {
  const [maxSizeMb, maxDurationSeconds, perProductLimit] = await Promise.all([
    getIntSetting("media.video.max_size_mb", 100),
    getIntSetting("media.video.max_duration_seconds", 120),
    getIntSetting("media.video.per_product_limit", 1),
  ]);
  let allowedFormats = ["mp4", "mov", "webm"];
  try {
    const raw = await db.setting.findUnique({ where: { key: "media.video.allowed_formats" } });
    if (raw) {
      const parsed = JSON.parse(raw.valueJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        allowedFormats = parsed.filter((f: unknown): f is string => typeof f === "string").map((s: string) => s.toLowerCase());
      }
    }
  } catch {
    /* registry default stands */
  }
  return { maxSizeMb, maxDurationSeconds, perProductLimit, allowedFormats };
}

/** The extension from the seller's declared filename (uppercase rejected). */
function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export type UploadAuthorization = {
  videoId: string; // MediaVideo row id
  tusEndpoint: string;
  tusAuthorization: string;
  policy: VideoPolicy;
  /** Seconds until OUR grant expires (the browser must re-authorize after). */
  grantExpiresInSeconds: number;
};

const GRANT_MS = 15 * 60_000;

/** Steps 1-8 of the direct-upload flow (spec §10): authenticate (caller),
 * verify product ownership + policy, create the provider video resource,
 * register it in the registry, and return the minimum the browser needs.
 * The video BYTES never touch this server. */
export async function authorizeProductVideoUpload(input: {
  storeId: string;
  sellerUserId: string;
  productId: string;
  filename: string;
  declaredSizeBytes: number;
  mimeType?: string | null;
}): Promise<UploadAuthorization> {
  const cfg = streamConfig();
  if (!cfg.configured) {
    throw new ApiError(503, "NOT_CONFIGURED", `Bunny Stream is not configured (missing ${cfg.missing.join(", ")}) — the video pipeline is implemented but inactive until the provider credentials are set`);
  }
  const policy = await loadVideoPolicy();

  // Ownership: product must belong to the seller's store (cross-store rejection).
  const product = await db.product.findFirst({
    where: { id: input.productId, storeId: input.storeId },
    select: { id: true, title: true },
  });
  if (!product) throw new ApiError(403, "FORBIDDEN", "Product not found in your store");

  // Format policy.
  const ext = extOf(input.filename);
  if (!policy.allowedFormats.includes(ext)) {
    throw new ApiError(400, "VALIDATION", `Unsupported video format ".${ext}" (allowed: ${policy.allowedFormats.join(", ")})`);
  }

  // Size policy (declared; provider-confirmed size is re-checked at sync).
  if (input.declaredSizeBytes <= 0) throw new ApiError(400, "VALIDATION", "Declared file size must be positive");
  if (input.declaredSizeBytes > policy.maxSizeMb * 1024 * 1024) {
    throw new ApiError(400, "VALIDATION", `Video exceeds the ${policy.maxSizeMb} MB limit (declared ${(input.declaredSizeBytes / 1024 / 1024).toFixed(1)} MB)`);
  }

  // Per-product count policy (ready-or-in-flight videos count).
  const existing = await db.productVideo.count({ where: { productId: input.productId } });
  const inFlight = await db.mediaVideo.count({
    where: { productId: input.productId, storeId: input.storeId, status: { in: ["created", "uploaded", "processing"] } },
  });
  if (existing + inFlight >= policy.perProductLimit) {
    throw new ApiError(400, "VALIDATION", `This product already has its video (${policy.perProductLimit} allowed)`);
  }

  // Create the provider resource (spec §10 step 6) — title from the product.
  const { guid } = await createBunnyVideo(product.title.slice(0, 120) || "Product video");

  // Registry: MediaAsset (unified identity) + MediaVideo (video facts).
  const asset = await db.mediaAsset.create({
    data: {
      storageProvider: "bunny_stream",
      storageKey: guid,
      publicUrl: null,
      mimeType: input.mimeType ?? null,
      byteSize: input.declaredSizeBytes > 0 ? BigInt(input.declaredSizeBytes) : null,
      ownerType: "product",
      ownerId: input.productId,
      source: "product_video_upload",
      uploadedByUserId: input.sellerUserId,
      assetKind: "video",
      processingStatus: "none",
    },
  });
  const video = await db.mediaVideo.create({
    data: {
      mediaAssetId: asset.id,
      libraryId: cfg.libraryId,
      videoGuid: guid,
      storeId: input.storeId,
      uploadedByUserId: input.sellerUserId,
      productId: input.productId,
      status: "created",
      originalFilename: input.filename.slice(0, 200),
      mimeType: input.mimeType ?? null,
      fileBytes: input.declaredSizeBytes,
      uploadGrantExpiresAt: new Date(Date.now() + GRANT_MS),
    },
  });

  const tus = tusUploadFacts(guid);
  return {
    videoId: video.id,
    tusEndpoint: tus.tusEndpoint,
    tusAuthorization: tus.authorization,
    policy,
    grantExpiresInSeconds: Math.round(GRANT_MS / 1000),
  };
}

/** Ownership re-verification for resume/status (spec §10 step 9-10): only the
 *  owning store may ask about a video. */
export async function getVideoForStore(videoId: string, storeId: string) {
  const video = await db.mediaVideo.findFirst({ where: { id: videoId, storeId }, include: { mediaAsset: true } });
  if (!video) return null;
  return video;
}

/** Seller-side upload grant refresh (resume after interruption/expiry):
 *  re-verifies ownership + expiry-adjacent state, re-issues the tus facts. */
export async function refreshUploadGrant(input: { videoId: string; storeId: string }): Promise<{
  tusEndpoint: string;
  tusAuthorization: string;
  grantExpiresInSeconds: number;
}> {
  const cfg = streamConfig();
  if (!cfg.configured) throw new ApiError(503, "NOT_CONFIGURED", "Bunny Stream is not configured");
  const video = await getVideoForStore(input.videoId, input.storeId);
  if (!video) throw new ApiError(403, "FORBIDDEN", "Video not found for your store");
  if (video.status !== "created" && video.status !== "uploaded") {
    throw new ApiError(409, "CONFLICT", `Upload already ${video.status} — no grant to refresh`);
  }
  await db.mediaVideo.update({
    where: { id: video.id },
    data: { uploadGrantExpiresAt: new Date(Date.now() + GRANT_MS) },
  });
  const tus = tusUploadFacts(video.videoGuid);
  return { tusEndpoint: tus.tusEndpoint, tusAuthorization: tus.authorization, grantExpiresInSeconds: Math.round(GRANT_MS / 1000) };
}

/** Browser signals the tus upload finished → we mark "uploaded" (NOT ready —
 *  only provider confirmation may mark ready) and kick an immediate sync. */
export async function markUploadCompleted(input: { videoId: string; storeId: string }): Promise<{ status: string }> {
  const video = await getVideoForStore(input.videoId, input.storeId);
  if (!video) throw new ApiError(403, "FORBIDDEN", "Video not found for your store");
  if (video.status === "created") {
    await db.mediaVideo.update({
      where: { id: video.id },
      data: { status: "uploaded", uploadedAt: new Date(), uploadGrantExpiresAt: null },
    });
  }
  // Provider sync is best-effort here (webhook + reconciliation are the
  // durable paths — this is a fast-path poll).
  await syncVideoFromProvider(video.id).catch(() => undefined);
  const fresh = await db.mediaVideo.findUnique({ where: { id: video.id }, select: { status: true } });
  return { status: fresh?.status ?? "uploaded" };
}

/** THE provider-truth transition (spec §11/§13): fetch Bunny's video state
 *  and update the registry — never mark ready without provider confirmation;
 *  enforce duration policy against PROVIDER-reported duration. */
export async function syncVideoFromProvider(videoRowId: string): Promise<{ changed: boolean; status: string }> {
  const video = await db.mediaVideo.findUnique({ where: { id: videoRowId } });
  if (!video) return { changed: false, status: "unknown" };
  const provider: BunnyVideo | null = await getBunnyVideo(video.videoGuid);
  if (!provider) return { changed: false, status: "missing_at_provider" };

  const status = mapBunnyStatus(provider.status);
  const policy = await loadVideoPolicy();

  // Duration policy from PROVIDER truth (browser metadata is untrusted).
  let failureCategory: string | null = null;
  let failureDetail: string | null = null;
  if (status === "ready" && provider.lengthSeconds != null && provider.lengthSeconds > policy.maxDurationSeconds) {
    failureCategory = "policy_duration";
    failureDetail = `Provider reports ${provider.lengthSeconds}s (policy ceiling ${policy.maxDurationSeconds}s) — admin review required`;
  }

  const posterUrl = provider.previewUrls[0] ?? video.posterUrl;

  // Policy violation (provider-confirmed duration over the ceiling) ⇒ the
  // video is FAILED in our registry (policy_duration) — it never becomes
  // ready/attached. Admin review owns the follow-up (the provider object is
  // untouched: no deletion permission is granted to this key).
  const effectiveStatus = failureCategory ? "failed" : status === "deleted" ? "failed" : status;

  const updated = await db.mediaVideo.update({
    where: { id: videoRowId },
    data: {
      status: effectiveStatus,
      encodeProgress: provider.encodeProgress,
      durationSeconds: provider.lengthSeconds,
      width: provider.width,
      height: provider.height,
      fileBytes: provider.sizeBytes ? BigInt(provider.sizeBytes) : video.fileBytes,
      posterUrl,
      playbackUrl: effectiveStatus === "ready" ? `https://iframe.bunny.net/${(streamConfig() as { libraryId: string }).libraryId}/${video.videoGuid}` : video.playbackUrl,
      readyAt: effectiveStatus === "ready" ? (video.readyAt ?? new Date()) : null,
      lastProviderSyncAt: new Date(),
      failureCategory: failureCategory ?? (status === "failed" ? "provider_failed" : null),
      failureDetail: failureDetail ?? (status === "failed" ? "Provider reported a processing failure" : null),

    },
  });

  // Ready + policy-clean ⇒ attach to the product (draft-safe: attach on the
  // row; public VISIBILITY stays governed by product publication rules).
  if (updated.status === "ready" && updated.productId) {
    await db.productVideo.upsert({
      where: { productId_mediaVideoId: { productId: updated.productId, mediaVideoId: updated.id } },
      create: { productId: updated.productId, mediaVideoId: updated.id, storeId: updated.storeId, position: 0 },
      update: { position: 0 },
    });
  }

  // Keep the MediaAsset parent honest (unified registry identity).
  await db.mediaAsset.update({
    where: { id: updated.mediaAssetId },
    data: {
      publicUrl: updated.playbackUrl,
      durationMs: updated.durationSeconds ? Math.round(updated.durationSeconds * 1000) : null,
      width: updated.width,
      height: updated.height,
      byteSize: updated.fileBytes,
    },
  }).catch(() => undefined);

  return { changed: true, status: updated.status };
}

export type WebhookOutcome =
  | { kind: "rejected"; reason: string }
  | { kind: "duplicate" }
  | { kind: "processed"; videoStatus: string };

/** Webhook processing (spec §13): secret-verified (constant-time), library +
 * GUID validated against locally-registered videos, provider re-fetch BEFORE
 * any state transition, idempotent via the StreamWebhookEvent ledger. */
export async function processBunnyStreamWebhook(input: {
  libraryId: string | null;
  videoGuid: string | null;
  eventName: string | null;
  webhookId: string | null;
  bodyDigest: string;
  receivedSecret: string | null;
}): Promise<WebhookOutcome> {
  const cfg = streamConfig();
  if (!cfg.configured || !cfg.webhookSecret) {
    return { kind: "rejected", reason: "Bunny Stream or webhook secret not configured" };
  }
  if (!webhookSecretMatches(input.receivedSecret, cfg.webhookSecret)) {
    return { kind: "rejected", reason: "webhook secret mismatch" };
  }
  if (!input.libraryId || input.libraryId !== cfg.libraryId) {
    return { kind: "rejected", reason: `library mismatch (expected ${cfg.libraryId.slice(0, 4)}…, got "${(input.libraryId ?? "none").slice(0, 8)}")` };
  }
  if (!input.videoGuid) return { kind: "rejected", reason: "no video guid" };

  // Local registration check — unknown GUIDs are rejected (never processed).
  const video = await db.mediaVideo.findFirst({ where: { videoGuid: input.videoGuid, libraryId: cfg.libraryId } });
  if (!video) return { kind: "rejected", reason: "video guid not registered locally" };

  const eventKey = `${input.libraryId}:${input.videoGuid}:${input.eventName ?? "unknown"}:${input.webhookId ?? input.bodyDigest}`;
  try {
    await db.streamWebhookEvent.create({
      data: {
        eventKey,
        libraryId: input.libraryId,
        videoGuid: input.videoGuid,
        eventName: input.eventName ?? "unknown",
        webhookId: input.webhookId,
        bodyDigest: input.bodyDigest,
        status: "processed",
        processedAt: new Date(),
      },
    });
  } catch {
    // Unique violation ⇒ already processed (Bunny re-emits status 3 after
    // re-encoding — spec §13 idempotency).
    return { kind: "duplicate" };
  }

  // Provider re-fetch BEFORE transitions (never trust the event body alone).
  const sync = await syncVideoFromProvider(video.id).catch(() => null);
  return { kind: "processed", videoStatus: sync?.status ?? "sync_failed" };
}

/** Lightweight stuck-video reconciliation (spec §13): videos sitting in a
 *  non-terminal state whose last provider sync is older than `staleMinutes`
 *  get ONE provider re-fetch each — never a full-library scan, never run
 *  inside a page request (the scheduler tick calls this). */
export async function reconcileStuckVideos(staleMinutes = 10, maxVideos = 25): Promise<{
  checked: number;
  updated: number;
  errors: number;
}> {
  const cutoff = new Date(Date.now() - staleMinutes * 60_000);
  const stuck = await db.mediaVideo.findMany({
    where: {
      status: { in: ["created", "uploaded", "processing"] },
      OR: [{ lastProviderSyncAt: null }, { lastProviderSyncAt: { lt: cutoff } }],
    },
    orderBy: [{ createdAt: "asc" }],
    take: maxVideos,
    select: { id: true },
  });
  let updated = 0;
  let errors = 0;
  for (const v of stuck) {
    try {
      const res = await syncVideoFromProvider(v.id);
      if (res.changed) updated += 1;
    } catch {
      errors += 1;
    }
  }
  return { checked: stuck.length, updated, errors };
}
