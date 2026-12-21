import { handle, ok } from "@/lib/api";
import { requireCap } from "@/lib/auth";
import { db } from "@/lib/db";
import { processingQueueStats, loadProcessingConfig } from "@/lib/media/processing/image-jobs";
import { IMAGE_PROFILES, PROFILE_KEYS, PROCESSING_VERSION } from "@/lib/media/processing/image-profile";
import type { MediaInfraProcessingData } from "@/lib/types/api-contract";

// ============================================================================
// GET /api/admin/media-infra/processing — the Image Processing tab payload
// (Phase 2C spec §16): honest pipeline status — config (from the validated
// settings), queue depth, worker heartbeat facts, variant + asset aggregates.
// NO fake metrics: every number is a DB aggregate; the worker liveness probe
// is the real health rail (:3006) and may honestly report unreachable.
// ============================================================================

const WORKER_PORT = 3006;

export const GET = handle(async () => {
  await requireCap("media.infra");

  const [config, queue] = await Promise.all([loadProcessingConfig(), processingQueueStats()]);

  const [readyVariants, failedVariants, variantBytes, byFormat, assetProcessing] = await Promise.all([
    db.mediaAssetVariant.count({ where: { status: "ready" } }),
    db.mediaAssetVariant.count({ where: { status: "failed" } }),
    db.mediaAssetVariant.aggregate({ _sum: { byteSize: true } }),
    db.mediaAssetVariant.groupBy({ by: ["format"], _count: { _all: true } }),
    db.mediaAsset.groupBy({ by: ["processingStatus"], _count: { _all: true }, where: { assetKind: "image" } }),
  ]);

  // Real liveness probe of the dedicated worker's health rail (internal port).
  let reachable: boolean | null = null;
  try {
    const res = await fetch(`http://127.0.0.1:${WORKER_PORT}/`, { signal: AbortSignal.timeout(2_000) });
    reachable = res.ok;
  } catch {
    reachable = false;
  }

  const assets: MediaInfraProcessingData["assets"] = { complete: 0, pending: 0, processing: 0, failed: 0, none: 0 };
  for (const g of assetProcessing) {
    if (g.processingStatus in assets) assets[g.processingStatus] = g._count._all;
  }

  const data: MediaInfraProcessingData = {
    enabled: config.enabled,
    profiles: PROFILE_KEYS.map((key) => ({
      key,
      label: IMAGE_PROFILES[key].label,
      widths: IMAGE_PROFILES[key].widths,
      square: Boolean(IMAGE_PROFILES[key].square),
      sizesHint: IMAGE_PROFILES[key].sizesHint,
    })),
    config: {
      webpQuality: config.webpQuality,
      avifQuality: config.avifQuality,
      jpegQuality: config.jpegQuality,
      formats: config.formats,
      maxDimension: config.maxDimension,
      maxPixels: config.maxPixels,
      concurrency: config.concurrency,
    },
    queue,
    variants: {
      ready: readyVariants,
      failed: failedVariants,
      totalBytesBytes: variantBytes._sum.byteSize ? Number(variantBytes._sum.byteSize) : 0,
      byFormat: byFormat.map((g) => ({ format: g.format, count: g._count._all })),
    },
    assets,
    worker: { url: "http://127.0.0.1:3006/", port: WORKER_PORT, reachable },
    processingVersion: PROCESSING_VERSION,
  };
  return ok(data);
});
