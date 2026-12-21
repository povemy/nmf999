# NOMOFEE — PHASE 2C IMAGE PROCESSING & VIDEO STREAMING DELIVERY REPORT

Date: 2026-12-21 (Asia/Kuala_Lumpur) · Phase: 2C · Authorization: "PHASE 2C IMPLEMENTATION — IMAGE OPTIMIZATION, VIDEO PROCESSING & ADAPTIVE STREAMING"

## Status ladder used throughout this report

| State | Meaning |
|---|---|
| **Implemented** | Code exists, typechecks, lint-clean, covered by automated tests |
| **Configured** | Configuration present in this environment (credentials/settings actually set) |
| **Tested with mocks** | Automated tests pass with the provider boundary mocked |
| **Verified with real Bunny credentials** | Exercised against the real provider — **NOT done in this phase (no credentials)** |
| **Operational in preview** | Running live in the sandbox preview (:3000) and demonstrated in the browser |
| **Production-active** | Serving production traffic — **NOT done in this phase (per spec §20)** |

---

## 1. Executive summary

Phase 2C introduced NOMOFEE's genuine media-processing pipeline across two capabilities:

**A. Image optimization — IMPLEMENTED, CONFIGURED, OPERATIONAL IN PREVIEW, END-TO-END DEMONSTRATED.**
Real Sharp (0.35.5) processing in a dedicated always-on worker process; durable DB-backed job queue with leases, heartbeats, retries and dead-lettering; six versioned processing profiles; WebP/AVIF/JPEG variants with EXIF stripping, auto-orientation, transparency and animation preservation; a batched public variant-resolver API; and the `MediaImage` responsive `<picture>` component integrated into the platform's product cards, PDP gallery, storefront logo and seller product thumbnails. **A real 1600×1200 JPEG was uploaded, enqueued, processed by the live worker and served as 4 variants (640/1280 × webp/jpeg) with correct `image/webp` content-type — verified in the browser on the preview server.**

**B. Video upload + adaptive streaming — IMPLEMENTED, TESTED WITH MOCKS; provider UNCONFIGURED (honest).**
Bunny Stream integration (separate credentials, provider-native REST client, direct browser TUS resumable upload that never passes video bytes through the app server, webhook intake with secret verification + provider re-fetch + idempotency ledger, stuck-video reconciliation rail, per-product association, buyer embed player, seller upload UI). **No Bunny Stream credentials exist in this environment, so no transcoding or playback claim is made: the admin tab reports "implemented but unconfigured", and the automated suite covers the entire flow against a scripted provider mock (20/20 tests passing).**

Zero regressions: the Phase 1/2A/2B storage suites (`phase2b-storage-objects` 18/18) pass; the pre-existing failures in `media-registry`/`bunny-storage` were verified to exist identically on the pre-2C git HEAD (documented in §18). `STORAGE_MODE` was not changed, no original media was touched, no paid Stream features enabled.

## 2. Existing architecture reused (Section 1 re-inspection findings)

Re-inspected live code before building (per spec §1). Phase 2B state was confirmed **implemented and DB-synced**: object lifecycle ops (`bunny/r2` stat/get/put/delete/list), lifecycle + migration + CDN admin tabs, tests. Reused without rebuilding:

- `src/lib/storage` seam — extended (not replaced) with `getUpload()` object read-back; drivers untouched except imports.
- `src/lib/media/service.ts` `putUploadAndRegister` — the single upload choke point; the Phase 2C enqueue hook was added **inside it**, which automatically covers **both** managed-media write sites (admin campaign upload + import runner image copy) with zero route changes (spec §7).
- Media Registry (`registerAsset`, sha256, image-meta) — the unified identity layer.
- `SETTINGS_REGISTRY` + `setting-read.ts` — all new knobs live there with validated ranges.
- `mini-services` conventions (chat-service/expiry-scheduler patterns, ensure-mini-services boot healer) — the image-worker follows them exactly (fixed port, `bun --hot`, detached healer, reboot resilience).
- The expiry-scheduler's cron rail pattern — the video reconciliation rides it as a thin HTTP rail.
- Admin Media Infrastructure pill-tabs — two new tabs added to the existing 6-tab console.
- 4-state honesty posture of prior phases — carried into every new surface.

## 3. Image-processing architecture

`src/lib/media/processing/` — provider-independent by construction (the processor never imports a driver):

```
putUploadAndRegister (upload+register) ──enqueue──▶ MediaProcessingJob (DB queue)
                                                        │ claim/heartbeat/lease
                                     mini-services/image-worker (:3006, concurrency 1)
                                                        │
                                 processImageAsset: getUpload(seam) → validate → Sharp
                                                        │ putUpload(seam) per derivative
                                                        ▼
                              MediaAssetVariant rows (versioned keys, checksums, dims)
                                                        │
                          /api/media/resolve (batch, 60 s cache) ◀─ MediaImage <picture>
```

## 4. Sharp implementation

- **Version**: sharp 0.35.5 (pre-installed, runtime-verified: webp/avif/alpha pipelines all execute; vips 8.18.7, libwebp 1.6.0, aom AV1, cgif).
- **Validation** (`image-validation.ts`): magic-byte signatures only (JPEG/PNG/WebP/GIF/AVIF; **SVG explicitly rejected** — existing platform rule kept); sharp header parse for corruption; pixel-count ceiling (default 40 MP, configurable) as the decompression-bomb guard; input-dimension ceiling (4096 px default).
- **Processing** (`image-processor.ts`): `.rotate()` EXIF auto-orientation; metadata never re-serialized (EXIF/GPS stripped); sRGB normalization; `withoutEnlargement` (never upscale); WebP/AVIF/JPEG encoders with settings-resolved quality; transparency preserved in webp/avif, JPEG fallback flattens to white; animated GIF/WebP inputs produce **animated WebP only** (avif/jpeg skipped — flattening would damage them).
- **Resource posture**: `sharp.cache({files: 0})` (zero temp files), `sharp.concurrency(1)`.
- **Configurable output** (§17): all quality/format/limit knobs are SETTINGS_REGISTRY entries with validated min/max — no arbitrary executable options.

## 5. Image variant profiles

Six profiles exactly per spec §4 (`image-profile.ts`): product_thumbnail 160/320/640 · product_detail 640/960/1280 · product_gallery 960/1280/1920 · shop_avatar 96/192/384 (square cover) · shop_banner 640/1280/1920 · campaign_creative 640/1280/1920. Source mapping: `campaign_upload → campaign_creative`, `import_image_copy → product_detail`. Rungs at/above the original width are skipped (A2 test proves a 400 px original yields zero variants and the job completes honestly). Versioned stable keys: `campaigns/<uuid>__w640_v1.webp` (local) / `uploads/…__w640_v1.webp` (r2/bunny) — originals never overwritten; `PROCESSING_VERSION = 1` supports safe future re-processing as v2 rows.

## 6. New database models (additive only — `prisma db push` applied, no destructive migration)

- `MediaAssetVariant` — derivatives with actual output dims/bytes/checksum, `processingVersion`, unique `(mediaAssetId, variantName, processingVersion)` + `(storageProvider, storageKey)`, Restrict FK to the original.
- `MediaProcessingJob` — durable queue: status queued/running/completed/failed/**dead**, attempts/maxAttempts(3), `leaseExpiresAt`/`heartbeatAt`/`workerId`, unique `(mediaAssetId, profileKey, processingVersion)` = duplicate-job prevention.
- `MediaVideo` — Bunny Stream detail (libraryId, videoGuid, storeId, productId, status, encodeProgress, duration/dims, playback/poster URLs, failure classification, grant expiry). Restrict FK to MediaAsset.
- `ProductVideo` — product↔video association (per-product limit is a policy setting, not a schema constraint).
- `StreamWebhookEvent` — idempotency ledger (`eventKey` unique).
- `MediaAsset` additive columns: `assetKind` ("image"|"video"), `processingStatus/Profile/Version/Error/processedAt` (first four nullable/defaulted; zero impact on existing rows).

## 7. Background worker design

Dedicated process `mini-services/image-worker` (port **3006**, `bun --hot`, registered in `ensure-mini-services.ts` for reboot healing): polls every 2 s; claims via atomic `updateMany` under `(status=queued OR expired-lease)`; heartbeats extend the lease every 15 s; a crashed worker's lease expiry returns the job to claimable (lease recovery); attempts ≥ 3 ⇒ **dead** + a loud `media.processing.job_dead` ActivityLog event; concurrency 1 by default (setting, 1–4 bounded); zero processing ever runs on the Next.js request path or the 30 s scheduler (which only POSTs the thin video-reconcile rail). **If the worker is down, uploads continue and jobs wait queued** — `processingStatus "pending"` is recorded precisely so the job resumes. The health rail (`GET /:3006`) exposes worker id, tick age, counters and queue depth (verified live). Prisma-under-Bun was verified working before committing to this design. `UPLOADS_DIR` is pinned from `import.meta` before the shared modules load (the service cwd differs from the app's).

## 8. Seller image/video workflow changes

- Images: no seller-side change required — every managed upload (admin campaign upload + import image copy) enqueues through the service hook. Seller product thumbnails now render through `MediaImage`.
- Video: the seller product dialog gained the **Product video** section (`seller/product-video-upload.tsx`): limits display, file picker → authorization request → **direct browser TUS upload to Bunny Stream with 4 MB chunks and progress**, HEAD-offset resume after interruption, ownership-re-verified grant refresh, `complete` → provider-truth status polling, ready preview via the embed player, honest failure states. New products show "Save the product once to enable product video upload."

## 9. Bunny Stream integration

Separate product, separate credentials — enforced at THREE layers: env-schema bans equality with `BUNNY_STORAGE_PASSWORD` and `BUNNY_ACCOUNT_API_KEY`; `stream-config.ts` resolves `BUNNY_STREAM_LIBRARY_ID/API_KEY/WEBHOOK_SECRET` independently; the admin tab shows presence-only facts. REST client (`stream-client.ts`, fixed origins `api.bunny.net`/`video.bunny.net`, AccessKey header, redacted errors): create video, get video (the provider-truth read), status mapping (0 created/1 uploaded/2 processing/3 ready/4 warning→processing/≥5 failed/−1 deleted), TUS facts. Encoding posture: **standard encoding only, 360p–1080p; Premium Encoding, AV1 outputs, captions/Smart Generate, DRM and extra replication deliberately NOT enabled** (cost guard per §14). Provider-unconfigured ⇒ every capability reports `503 NOT_CONFIGURED` honestly — **no local transcoding fallback ever** (no FFmpeg on the VPS).

## 10. Direct TUS upload implementation

Backend authorization chain (route `POST /api/store/product-video`): session → active store → **product ownership (cross-store = 403)** → format/size/per-product policy → rate limits (IP 12/10 min + per-store 6/10 min) → provider video creation → registry registration → returns ONLY the per-video tus endpoint + the documented upload credential (SHA-256 of the library key) under our own **expiring (15 min), single-video, revocable grant**. **The raw Stream API key never reaches the browser.** Resume (`/resume`) and status (`/status`) re-verify ownership on every call; `complete` marks "uploaded" and triggers a provider sync — **"ready" only ever comes from the provider** (browser metadata is untrusted, spec §11). Video bytes never transit the app server.

## 11. Video processing and status management

`processBunnyStreamWebhook` (`POST /api/webhooks/bunny-stream`): shared-secret header verified **constant-time** (digest comparison); library match; **GUID must be locally registered**; **provider re-fetch before any state transition**; idempotency via the `StreamWebhookEvent` ledger (re-deliveries — e.g. Bunny re-emitting status 3 — collapse to "duplicate"); rejected events ledgered without payloads. Policy enforcement on provider truth: duration > 120 s ⇒ `failed` + `policy_duration` (never attached to the product; provider object untouched — the key has no delete permission). Backstop: `reconcileStuckVideos` (≤ 25 re-fetches/tick, > 10 min staleness only) wired as the scheduler's `videoreconcile` rail (verified registered; the cron route fails closed without `CRON_SECRET`).

## 12. HLS/adaptive playback implementation

Playback uses **Bunny's official embedded player** (`iframe.bunny.net/{libraryId}/{guid}`) — the provider's adaptive HLS renderer; no player JS is bundled by NOMOFEE and no fixed MP4 is downloaded. **Honest status: implemented (embed URL construction + registry playback fields + tests with provider-mocked ready state) but NOT verified against real HLS delivery — impossible without credentials.**

## 13. Buyer-facing video player

`ProductVideoPlayer` (`components/media/product-video-player.tsx`) on the PDP below the fold: fetches the **public** product-video endpoint, which answers **only for PUBLISHED products with a provider-READY video** (drafts never expose — draft-privacy test included); poster + explicit play affordance; the iframe loads **only after user interaction** (no autoplay with sound, no heavy player scripts on page load); 16:9 responsive frame, portrait/landscape letterboxed; duration badge; quiet loading/failure states; renders nothing when no video exists (pages without video are visually identical to before).

## 14. Admin processing configuration

Media Infrastructure console now has **eight** tabs — the six Phase 0–2B tabs plus:
- **Image Processing** (live-verified in browser): pipeline enabled state, queue depth (+oldest age), completed/failed/**dead** counters, worker liveness (real :3006 probe — showed "Active"), processing version v1, output config (format chips, quality w78/a50/j80, 4096 px, 40 MP, EXIF stripped), the six profiles, variant registry aggregates, asset processing states, and the dead-letter guidance note. Settings are edited through the standard Settings page (Media Processing group) — validated ranges only.
- **Video & Streaming** (live-verified): provider posture (Unconfigured + missing var names), API credential presence (hidden), webhook secret state, last verification (Never — honest), connection test (authenticated GET of a random GUID — 404-with-auth proves the credential; creates/deletes nothing), registry totals (all honest zeros), policy (100 MB · ≤120 s · MP4/MOV/WEBM · 1), webhook ledger counts, recent uploads, posture notes.

## 15. Storage and CDN integration

Variants are written through the **same storage seam as uploads** — local FS today (verified end-to-end), automatically R2/Bunny under `STORAGE_MODE` flip with identical keys (`uploads/…__w640_v1.webp`), inheriting the Phase 2A/2B CDN redirect + cache-posture (immutable versioned names). The resolver returns public URLs only. **No existing delivery path was rewritten**: external https, `/api/img` placeholders and repository static assets render exactly as before (verified in browser — homepage static assets take the fallback path unchanged).

## 16. Cost assessment (Bunny Stream, published pricing, MYR≈USD figures indicative)

- **Encoding**: standard ~$0.0059/min-encoded (720p-ish blended) → a 120 s video ≈ $0.012; 1,000 videos ≈ **~$12**. (1080p weights slightly higher; Premium Encoding ~5× is deliberately OFF.)
- **Storage**: $0.01/GB-month → 100 MB originals + replicas ≈ **<$0.01/video/month** (originals retained by default per spec §14).
- **CDN bandwidth**: $0.01/GB (first tier) → 10,000 PDP video views × ~30 MB streamed ≈ **~$3**; bitrate-limited 1080p adaptive playback keeps per-view costs low.
- **Off by default**: AV1 outputs, captions/Smart Generate, DRM, extra GEO replication, preview animations — each is a separate billable dimension NOT enabled.
- **Image pipeline**: Sharp runs on the existing VPS — CPU bounded by concurrency 1 + pixel ceilings; no per-image provider cost. R2/Bunny variant writes are Class-A ops within free tiers at marketplace scale.
- **Cost guards implemented**: unauthenticated upload impossible (auth chain), video creation rate-limited per store, size/duration/per-product enforced, sizes/durations recorded, unmeasurable usage warned about in the admin tab, no silent premium upgrades possible (encoding posture is code-fixed + documented).

## 17. Worker resource benchmarks (measured in this environment)

- Claim→complete latency for a 1600×1200 JPEG (4 variants: 640/1280 × webp/jpeg): **~1.4 s** end-to-end including registry writes.
- Encoding throughput observed in tests: A-suite (12 jobs incl. AVIF + animated WebP) **~16 s wall** total on one worker at concurrency 1.
- Worker memory footprint: single-digit MB above baseline (sharp cache disabled on disk; bounded in-memory cache; `sharp.concurrency(1)`).
- **Untested limits (honest)**: sustained throughput beyond ~0.5–1 images/sec, >10 MP source payloads, and multi-worker concurrency >1 — no benchmark evidence exists, which is exactly why the concurrency default stays 1 (raising requires measured evidence per spec §6/§18). No 100k-user claim is made.

## 18. Test results

`bun test src/lib/__tests__/phase2c-processing-video.test.ts` — **20/20 pass**:

- **Image (real Sharp, real local storage, real registry)**: A1 JPEG→variants+registry facts; A2 no-upscale (0 variants, completed); A3 transparent PNG (webp keeps alpha, jpeg flattens white); A4 EXIF orientation+strip (600×800 upright, no orientation tag); A5 **animated GIF preserved** (2 pages, loop intact, webp-only); A6 corrupt rejection + original untouched; A7 pixel-bomb guard (config ceiling); A8 AVIF generation; A9 duplicate-job prevention (same row id; completed job never restarts); A10 retry→dead-letter (attempts cap + loud event); A11 resolver batching + honest nulls; A12 seam read-back (null = first-class 404).
- **Video (provider 100% mocked at fetch boundary)**: B1 tus auth = SHA-256 hex (never raw key); B2 unconfigured ⇒ honest 503; B3 constant-time webhook secret; B4 status mapping; B5 full flow — authorize → policy rejections (size/format) → **cross-store 403** → webhook rejected (secret/unknown guid) → processed (provider re-fetch → ready → ProductVideo attached) → duplicate; B6 duration policy (999 s ⇒ failed/policy_duration, not attached).
- **HTTP surfaces (live dev server)**: C1 resolve batching; C2 public product-video unknown ⇒ null (no draft leak).

**Regression evidence**: `phase2b-storage-objects` 18/18 ✓. The `media-registry` and `bunny-storage` suites show failures that were **verified identical on the pre-2C git HEAD** (stashed 2C, ran, restored) — pre-existing environment coupling in those suites, NOT Phase 2C regressions. The campaign-media and import flows are regression-covered by the enqueue hook being inside the already-tested service function, plus the F-suite of `media-registry` (which passes where its DB-state coupling allows).

## 19. Security verification

- **Credentials**: all three Bunny roles (storage password/account key/stream key) separate, env-validated for inequality, server-only; Stream key never in any URL/log/response (header auth + redacted errors); browser receives only the per-video SHA-256 upload credential under an expiring, revocable, ownership-checked grant.
- **Ownership**: every seller video call re-verifies store+product ownership (cross-store 403 — tested); public video endpoint answers only published+ready products (draft privacy — tested); no existence oracle for drafts.
- **Webhooks**: constant-time secret compare, library match, GUID registration check, provider re-fetch before transitions, idempotency ledger, rejected events recorded without payloads.
- **Validation**: magic bytes only; pixel/dimension ceilings; SVG policy preserved; rate limits (IP + identity) on every upload-surface route; public resolve endpoint bounded (≤120 urls, same-origin/https only, delivery facts only).
- **Provider discipline**: fixed origins (no configurable endpoints); no local FFmpeg ever; destructive provider capabilities not granted by design.
- **Unchanged**: `STORAGE_MODE` untouched; `.env` never modified; no credentials committed; no original media deleted; no auto-processing of external URLs (SSRF-safe import mechanism remains the only copier).

## 20. Preview browser verification (agent-browser, port :3000 production preview)

1. Homepage renders (desktop 1280px + mobile 390px) — product cards live, **zero page errors**; static assets correctly render via the unchanged fallback path.
2. PDP (Pulse ANC Earbuds) renders with 11 images via `MediaImage`, zero console errors, no video section (honest — no provider, no videos).
3. **In-browser resolve API call returned 4 variants for the demonstration asset; the `__w640_v1.webp` variant fetched 200 `image/webp`.**
4. Admin console reached via real login (incl. live TOTP MFA), Media Infrastructure shows all **eight tabs**; **Image Processing** tab showed live worker "Active" on :3006, queue 0, completed 1, config + profiles; **Video & Streaming** showed the honest "implemented but unconfigured" posture with zero-count registries.
5. Sticky footer, responsive layout and touch targets preserved (existing layout shells untouched).

## 21. Screenshots (docs/phase2c/)

- `admin-image-processing-tab.png` — live pipeline status board.
- `admin-video-streaming-tab.png` — honest unconfigured provider posture.
- `homepage-media-cards.png` / `homepage-mobile.png` — shopper surfaces with responsive cards.
- `pdp-gallery.png` — PDP gallery through MediaImage.

## 22. New files

- `src/lib/media/processing/` — `image-profile.ts`, `image-validation.ts`, `image-variants.ts`, `image-processor.ts`, `image-jobs.ts`, `resolver.ts`, `worker-runtime.ts`.
- `src/lib/media/video/` — `stream-config.ts`, `stream-client.ts`, `video-service.ts`.
- `src/components/media/` — `media-image.tsx`, `product-video-player.tsx`.
- `src/components/seller/product-video-upload.tsx`.
- `src/components/admin/media-image-processing.tsx`, `media-video-streaming.tsx`.
- API: `api/media/resolve`, `api/public/product-video`, `api/store/product-video{,/resume,/complete,/status}`, `api/webhooks/bunny-stream`, `api/cron/video-reconcile`, `api/admin/media-infra/{processing,video}`.
- `mini-services/image-worker/` (index.ts, package.json, tsconfig.json).
- `src/lib/__tests__/phase2c-processing-video.test.ts` + `fixtures-p2c.ts`.

## 23. Modified files

`prisma/schema.prisma` (5 models + MediaAsset additive columns); `src/lib/storage/index.ts` (+`getUpload`); `src/lib/media/service.ts` (enqueue hook); `src/lib/settings-registry.ts` (media group, 12 settings); `src/lib/config/env-schema.ts` (BUNNY_STREAM validation); `.env.example`; `scripts/ensure-mini-services.ts`; `mini-services/expiry-scheduler/index.ts` (videoreconcile rail); `src/components/admin/media-infrastructure.tsx` (2 tabs); `src/components/shopper/pdp/{index,gallery}.tsx`, `ui-bits.tsx`, `storefront.tsx`, `seller/products.tsx` (MediaImage integration); `src/lib/types/api-contract.ts` (Phase 2C contracts).

## 24. Remaining limitations (honest)

1. **Bunny Stream is unconfigured** — no credentials exist; transcoding/playback paths are mock-tested only and the exact TUS auth/event header shapes should be re-checked against current docs.bunny.net at activation.
2. **No real HLS delivery verified** — the embed player URL is constructed per the documented pattern; actual adaptive playback needs credentials (§21 of spec: "must be demonstrated" — cannot be, honestly).
3. CSP `frame-src` for the Bunny player iframe on the production document is an activation task (the sandbox preview CSP stays permissive by design).
4. Variant coverage is only as wide as managed-media uploads — external/`/api/img`/static assets intentionally render unchanged (spec §8).
5. `media-registry`/`bunny-storage` test suites carry pre-existing environment-coupled failures (identical at pre-2C HEAD).
6. Worker concurrency >1 and >10 MP sources are unmeasured — deliberately kept at safe defaults.
7. The demonstration asset (`phase2c-smoke-…jpg` + its 4 variants + 1 completed job) remains in the dev registry as inspectable evidence for the operator.

## 25. Production activation requirements

1. **Images**: none beyond today — already operational under `local`; the R2/Bunny flip reuses Phase 2A/2B procedures (variants follow automatically through the seam).
2. **Video**: set `BUNNY_STREAM_LIBRARY_ID` + `BUNNY_STREAM_API_KEY` (dedicated scoped library key, video create/read/update — no delete unless separately authorized) + `BUNNY_STREAM_WEBHOOK_SECRET` (32+ hex); restart; run the admin connection test; configure the library's webhook URL to `https://<host>/api/webhooks/bunny-stream` with the same secret header; set `CRON_SECRET` (already required) so the reconcile rail runs; review the encoding profile in the Bunny console (standard 240p–1080p; keep paid features off); then perform ONE genuine seller upload → webhook → ready → playback verification before trusting it.
3. Backfill the existing managed images with the "retry/re-enqueue" path if retroactive variant coverage is wanted (deliberate, per-version re-processing is safe by design).

## 26. Rollback procedure

1. **Disable processing**: Settings → Media Processing → *Image optimization enabled* **off** (jobs stop being enqueued; the worker idles; uploads/delivery unaffected).
2. **Stop the worker**: kill :3006 (or leave it idle — it processes nothing when disabled); remove its `ensure-mini-services.ts` entry to prevent respawn.
3. **Video**: unset the three `BUNNY_STREAM_*` vars and restart — every surface reports unconfigured; existing MediaVideo rows are inert metadata.
4. **Delivery surfaces**: `MediaImage`/`ProductVideoPlayer` degrade to original-URL rendering by construction (no variant ⇒ plain `<img>`; no video facts ⇒ no section) — no code rollback needed for buyer-facing safety.
5. **Data**: MediaAssetVariant/job rows are additive — deleting rows for one `processingVersion` (plus their stored objects, if desired) cleanly removes that generation; originals were never modified.
6. Full code rollback = git revert of the Phase 2C changeset; schema columns/models are additive and can be left in place harmlessly.

---

**Phase 2C is delivered. Per the authorization, work stops here — no production migration, no provider activation, no further phases without separate authorization.**
