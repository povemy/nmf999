# NOMOFEE — Central Media Management Architecture Assessment

**Task type:** Architecture investigation & planning (READ-ONLY — no code, schema, env, or deployment changes were made).
**Status:** Assessment complete; awaiting operator authorization before any implementation.
**Scope:** A centralized *Media Infrastructure* administration section inside the existing NOMOFEE Admin Backend — configuration, monitoring, management, and future expansion of the platform's media infrastructure.
**Sources:** Direct source inspection (`src/lib/storage/**`, `src/proxy.ts`, `src/lib/admin-caps.ts`, `src/lib/settings-registry.ts`, `src/lib/psp-credential-vault.ts`, `src/lib/update-center/**`, `src/components/admin/**`, `prisma/schema.prisma`, `src/lib/config/env-schema.ts`, admin API routes) plus the preceding *Complete Media Infrastructure & Media Lifecycle Audit* (which established the media-side facts cited below).

---

## 0. The One-Paragraph Verdict

NOMOFEE has a **solid backend storage seam but zero administrative management surface for it**. The storage abstraction (`src/lib/storage`) is real and driver-based, but it is configured by **environment variables read once per process** — there is no admin API, no admin UI, no database record, no monitoring, and no registry behind it. The admin backend itself, however, is mature and highly conventionalized (44 nav views, capability matrix, settings registry, secret vault pattern, staged connection-test precedent, operational-module precedent in the Update Center), so a "MEDIA INFRASTRUCTURE" section slots in cleanly **without any new application, authentication, or route architecture**. The single largest new backend piece required by the proposed structure is the **central media registry** (Section D) — it does not exist in any form and gates the Media Library, safe deletion, monitoring, and migration features behind it.

---

## 1. Existing Backend Media Architecture (summary)

Full detail was delivered in the preceding Media Infrastructure Audit; the load-bearing facts:

| Layer | What exists | Status |
|---|---|---|
| Storage seam | `src/lib/storage/index.ts` — `putUpload(subDir, filename, bytes, {contentType}) → {key, url, bytes}`; path-traversal guards apply to every driver; `storageMode` read **once per process** | IMPLEMENTED / OPERATIONAL |
| Local driver | writes `<cwd>/public/uploads/<sub>/<name>` (`UPLOADS_DIR` override); create-if-missing; **no delete primitive** | ACTIVE |
| R2 driver | `src/lib/storage/r2.ts` — SigV4 PUT via `aws4fetch`, immutable `Cache-Control` on objects, 30 s timeout; **no delete/presign/list/lifecycle/purge** | IMPLEMENTED / DORMANT |
| Supabase mode | reserved name, throws loudly | SCAFFOLDED (name only) |
| Legacy CDN redirect | `src/proxy.ts:78–128, 302–307` — 308 `/uploads/*` → `R2_PUBLIC_BASE_URL` when `STORAGE_MODE=r2` | IMPLEMENTED / DORMANT |
| Write sites | exactly two, both routed through the seam: admin campaign-media (multipart, magic-byte validated) and import runner `copyExternalImage` (SSRF-guarded) | OPERATIONAL |
| Validation | magic bytes, MIME allowlists, size caps, SSRF suite (`safe-fetch.ts`), URL guard | OPERATIONAL (strong) |
| Image processing | none at runtime; `sharp` used only by offline icon scripts | MISSING |
| Video / audio | nothing at all (ffmpeg present on the system, never invoked by code) | MISSING |
| Background media jobs | none — 12 scheduler rails exist, none touch media | MISSING |
| Deletion / GC | nothing is ever deleted; no orphan detection | MISSING |
| Registry / metadata | DB stores URL strings only, scattered across ≥12 business tables | MISSING |

Key architectural constraints discovered:

- **The DB persists only URLs** (`storage/index.ts:16` — "THE ONLY value the DB ever stores"); bytes/mime exist only ephemerally in the seam return value and `AdminAuditLog.afterJson`.
- **The seam exports only `putUpload`** — no `stat`, no `head`, no `delete`, no `list`.
- Both write sites are already routed through the seam, so instrumentation is a single-point change.

---

## 2. Existing Admin Media-Management Capabilities

Classification per the brief's A–L checklist, distinguishing the **backend seam** from an **administrative interface** (they are not the same thing):

| # | Capability | Status | Evidence |
|---|---|---|---|
| A | Central Media Storage Service | **Backend: IMPLEMENTED/OPERATIONAL · Admin surface: MISSING** | seam + 2 write-sites; zero admin routes touch it |
| B | Storage provider abstraction | **Backend: IMPLEMENTED** (local/r2 drivers + reserved supabase; env-gated) | `storage/index.ts:56–69` |
| C | Provider configuration management | **COMPLETELY MISSING** | env-vars only (`STORAGE_MODE` + 5 `R2_*`), commented out in `.env.example:175–199`; no Setting rows, no admin route |
| D | Media upload management | **PARTIAL — one endpoint, no management** | campaign-media operational; no quotas, no list, no library |
| E | Media metadata management | **COMPLETELY MISSING** | no columns anywhere; audit-log `afterJson` only |
| F | Media registry | **COMPLETELY MISSING** | 119 models, none is a media registry |
| G | CDN configuration management | **DORMANT SCAFFOLD** | 308 layer + immutable headers exist; no config surface, no purge API |
| H | Image optimization configuration | **COMPLETELY MISSING** (nothing exists to configure) | optimizer bypassed by documented convention |
| I | Video processing configuration | **COMPLETELY MISSING** | — |
| J | Media processing queue management | **COMPLETELY MISSING** (no queue infra at all) | inline execution only |
| K | Storage usage monitoring | **COMPLETELY MISSING** | no `statSync`/`du`/metrics anywhere; per-upload bytes in audit log only |
| L | Media lifecycle management | **COMPLETELY MISSING** | append-only store, "nothing is ever deleted" (`storage/index.ts:33`) |

What an administrator can do with media **today**:

1. Upload a campaign creative (one button in the campaign editor → `POST /api/admin/campaign-media`).
2. View per-upload audit rows (`url/bytes/mime` in the Audit Log viewer with DiffViewer).
3. Edit `MarketplaceBanner.imageUrl` as a raw string field.

There is **no** media library, no provider status view, no storage stats, no CDN config, no processing config, and no migration tooling.

---

## 3. Existing Storage Configuration Mechanism

The authoritative decision rule already present in the codebase (env vs DB-Setting), which the new module must follow:

- **Driver selection + credentials = environment variables, boot-validated** (`src/lib/config/env-schema.ts:107–150`: warn-dev / fatal-prod; `STORAGE_MODE ∈ {local, r2, supabase}`, with `supabase` explicitly rejected as undriven). Read **once per process** — a flip requires a restart. This is the documented "deploy-day flip" design.
- **Runtime operational knobs = `Setting` table via `SETTINGS_REGISTRY`** (`src/lib/settings-registry.ts`, validated PUT with mass-assignment protection in `api/admin/settings/route.ts`), read via `getInt/getBool/getStringList` helpers with registry-default fallback.
- **Runtime-staged secrets = the PSP-vault pattern** (`lib/psp-credential-vault.ts`: AES-256-GCM, `v1.<iv>.<tag>.<ct>` envelope, dedicated env key, masks only in API responses, admin password re-verification on writes). Counter-example to avoid: `ads.platform.*AccessToken` plaintext Setting strings.
- **Secret values never reach the browser**: existing precedent returns masks (`sk_l••••1234`), constant-length masks, or presence booleans only.

**Implication for the proposed module:** "administrators select a provider" **cannot be a live runtime switch today**. The honest v1 is a *status + test + guidance* surface (show active mode, validate envs, test connection, display the restart/flip procedure), with runtime provider switching deferred until either (a) the seam gains a per-request mode read with validation, or (b) a vault-backed provider-config table is introduced (PSP-vault pattern). This distinction must be explicit in the UI to avoid implying capability that does not exist.

---

## 4. Missing Administrative Capabilities

Everything in the proposed Section A–H checklist that has no backend today:

- Provider status/health surface and connection testing for storage.
- CDN configuration and cache purge.
- Media registry / library (search, variants, references, safe delete).
- Image-processing configuration (quality, WebP/AVIF, thumbnails, variants, EXIF).
- Video/streaming configuration — entirely.
- Media metrics (usage, growth, failures, orphans).
- Base64-in-Postgres accumulation visibility (`ReturnRequest.evidenceJson`, `ShipmentEvent.proofImageUrl`).
- Migration / dry-run / checksum / orphan-reconciliation tooling.
- Quota enforcement (`Plan.mediaLimitMb` is seeded but referenced by zero code).

---

## 5. Recommended Backend Service Architecture

The proposed architecture is **compatible with the repository**, with refinements grounded in existing conventions:

```mermaid
flowchart TD
    subgraph UI["Admin UI (client-side view, no new route)"]
        MI["media-infrastructure.tsx<br/>(admin-shell view — Overview/Providers/CDN/Library/<br/>Processing/Video/Monitoring/Migration pill-tabs)"]
    end
    subgraph API["src/app/api/admin/media-infra/**"]
        R1["GET overview / status"]
        R2["providers: status · test · guidance"]
        R3["cdn: config · purge"]
        R4["library: list · detail · refs"]
        R5["processing: config (Setting registry)"]
        R6["monitoring: stats · events"]
        R7["maintenance: dry-run · reconcile · migration"]
    end
    subgraph SVC["src/lib/media/** (server-only services)"]
        CFG["media-config service<br/>(env resolve + Setting rows + registry defaults)"]
        REG["media-registry service<br/>(MediaAsset CRUD + reference scan)"]
        STATS["media-stats service<br/>(du/statSync + AdminAuditLog aggregation)"]
        TEST["provider-test service<br/>(GitHub-connection-test pattern)"]
        MIG["migration service<br/>(dry-run, checksum, idempotent copy)"]
    end
    SEAM["existing seam: src/lib/storage"]
    DRIVERS["drivers: local (active) · r2 (dormant) ·<br/>+ future: generic S3-compatible (Bunny/AWS/B2) · CDN edge config"]
    DB[("Setting · MediaAsset (new) · AdminAuditLog · AdminUser")]
    STORE[("public/uploads today · object storage at flip")]
    MET["lib/metrics.ts recordEvent<br/>+ scheduler rail (30 s) for background ops"]

    MI -->|useApi/apiSend + authHeaders| API
    API --> SVC --> DB
    API --> SEAM
    SEAM --> DRIVERS --> STORE
    TEST -->|HEAD/PUT probe + redacted errors| DRIVERS
    REG -->|writes on putUpload instrumentation| SEAM
    STATS --> STORE
    MIG --> SEAM
    SVC -.->|auditAdmin on every mutation| DB
    MET -.-> MIG
```

Design rules taken from the repo's own precedents:

- Domain logic lives in `src/lib/media/*` (server-only, lazy Prisma import so nothing leaks into client bundles).
- Every route = `handle()` + `rateLimit` + `requireCap` + `ok()/okPaged()` envelope + `_helpers` input parsing.
- Every mutation = `auditAdmin()` with **keys + masks only** (never secret values).
- Connection tests follow the **GitHub staged-probe pattern** (`lib/update-center/github-connection.ts`): fixed endpoint, `AbortController` timeouts, classified result codes, durable test row, and a **fresh-matching-test guard before any activation**.
- Background operations land as a **new scheduler rail** (the only existing out-of-band execution surface — 12 rails at 30 s cadence, heartbeat markers auto-listed by `/api/health/scheduler`) rather than new queue infrastructure.

---

## 6. Recommended Admin Navigation Structure

- **Location:** one nav item `media-infra` — either in the existing **System group** (beside `update-center`/`health`, `admin-shell.tsx:220–237`) or a new dedicated group. View = `requireAdmin` surface with server-side cap-gated actions (the Update-Center pattern: every admin role can *watch*; destructive actions are cap-gated).
- **Internal structure:** a single view file using **internal pill-tabs** for the 8 proposed sections (exactly like `update-center.tsx`'s `ucTab` — "never a separate menu item"), splitting into a directory + barrel export (`media-infrastructure/` + `media-infrastructure.tsx`) if it approaches the ~2,850-line ceiling, as the `affiliate/` module does.
- **Registration recipe (exact):**
  1. lucide icon import — `admin-shell.tsx` lines 6–49;
  2. component import — after line ~105;
  3. `NAV_GROUPS` entry — lines 117–238 (`{ view: "media-infra", label: "Media Infrastructure", icon: X, caps?: [...] }`);
  4. `VIEW_MAP` entry — lines 247–292.
  `VIEW_TITLES` auto-derives; `page.tsx` and routing are untouched (single-page rule: admin is a lazy `dynamic()` chunk inside `AppRoot`; views are client state, no URLs).
- **Reuse, don't rebuild:** `PageHeader`, `KpiCard`, `StatusChip/statusTone`, `HealthDot/CheckRow`, `EmptyState/ErrorState(mfaLocked)`, `TableSkeleton`, `Pager`, `ScrollY`, `Field`, `ConfirmDialog/TypingConfirm/ReasonDialog`, `DiffViewer`, `CopyButton`, `BreakdownChips`; the `useApi/apiSend/useDebounced` data pattern with 15–30 s polling + backoff; `useAdminCaps()` for button gating; sonner toasts; `min-h-[44px]` touch targets; `body.backend-ui` theming scope; the finint precedent of "compact, operational" styling.

### Section-by-section feasibility of the proposed 8 tabs

| Tab | Feasibility with existing functionality | New backend required |
|---|---|---|
| **A — Overview** | Feasible day-one **honestly** — most tiles read "not configured"; disk usage measurable via `statSync` walk; upload counts derivable from `AdminAuditLog`; `imagesCopied` import counter exists but is rendered nowhere (wire it) | Minimal (one status route) |
| **B — Storage Providers** | Feasible as **status/test/guidance** — see Section 3 constraint: provider *selection* is deploy-time env, not runtime admin state | Status route + test service |
| **C — CDN Management** | New config surface; purge = new small API driver; config distinct from storage (correct in the brief) | New |
| **D — Media Library** | **Blocked on the registry** — no metadata exists to list | `MediaAsset` table + registry service (critical path) |
| **E — Image Processing** | All new backend; `sharp` installed but runtime-inert | Processing pipeline + Setting knobs |
| **F — Video & Streaming** | Greenfield (no conflicting scaffolding exists) | Everything |
| **G — Media Monitoring** | Partial: `recordEvent` counters + new stats service | Stats service + metrics |
| **H — Migration & Maintenance** | Feasible — and nearly trivial **today** because files are uuid/hash-addressed, immutable, and `public/uploads` currently holds only `.gitkeep`. This is an argument for building the registry **before** volume arrives | Migration service + dry-run |

---

## 7. Proposed Database Changes (design only — nothing created)

1. **`MediaAsset`** (the registry; the load-bearing new table):
   `id`, `key` (unique — the seam key), `provider`, `url`, `mime`, `bytes`, `width?`, `height?`, `durationMs?`, `checksum?`, `ownerType/ownerId?`, `source` (`campaign-media | import | backfill`), `status` (`active | orphaned | pending-deletion | processing`), `variantsJson?` (derived sizes/formats), `refsJson` or a `MediaAssetReference` child table (`entityType/entityId` — **required before any delete flow**), `createdAt/updatedAt`.
   Backfill sources: existing repo assets + future `putUpload` instrumentation (single-point change — both write sites route through the seam).
2. **`MediaProviderTest`** (GitHub-`GithubConnectionTest` analog): `id`, `provider`, `configFingerprint`, `stagesJson`, `resultCode`, `testedBy/testedAt` — enables fresh-test-before-activation guards.
3. **`MediaMigrationJob`** (Section H): dry-run `reportJson`, phase, progress, error rows — modeled on `ImportJob`/`UpdateDeployment` conventions.
4. **`Setting` registry entries** for runtime knobs (image quality, max dimensions, variant toggles, processing caps) — through the existing `SETTINGS_REGISTRY` validation path; no schema change.
5. **Explicitly NOT in v1:** provider credentials in the DB. Env-first per the deploy-day design; if runtime-staged credentials are later wanted, use the PSP-vault pattern (dedicated table + AES-256-GCM + dedicated env key), never plaintext Setting strings.

---

## 8. Security and RBAC Requirements

Mapped to existing machinery — **no new authentication system**:

- **New capability `media.infra`** (suggested roles: `superadmin, ops`), appended to `MFA_REQUIRED_CAPS` since it rewrites live infrastructure (enforced centrally by `requireAdmin()`'s MFA enrollment gate; read-only browsing can stay `requireAdmin`).
- **CSRF inherited** from the `proxy.ts` choke point (Bearer + `X-SM-Client: web` marker + same-origin rules + 8 MB ceiling — the admin client already sends both headers on every request).
- **Privileged-operation escalation ladder** (already in the repo, to be wired deliberately for each action):
  `rateLimit` → `requireCap` → **admin password re-verification server-side** (scrypt timing-safe, constant 400 ms delay, denial audited — psp-credentials pattern) → `TypingConfirm` / `409 CONFIRMATION_REQUIRED` typed confirmation → `auditAdmin` with keys + masks only.
- Applies to: **provider activation, credential replacement, storage migration, legacy-redirect activation, and every destructive media operation** (which are additionally gated on reference tracking being built first — the brief's own rule, which the codebase currently cannot satisfy because no reference data exists).
- **The browser never receives credentials**: masks/presence booleans only, matching the GitHub-connection and PSP-vault precedents.

---

## 9. Provider Configuration Requirements

Per the env-first rule:

- `STORAGE_MODE`, `R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET/R2_PUBLIC_BASE_URL`, `UPLOADS_DIR` remain **server env** (boot-validated by `env-schema.ts`).
- The admin surface renders: active mode (from resolved runtime), per-provider **presence/validation status** (never values), connection-test button (staged probe), storage availability check (local: `statSync` + free space; R2: HEAD/PUT probe), last provider errors (from audit log + test rows), migration requirements, and the documented flip procedure.
- A future S3-compatible set (`S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID/SECRET`, `S3_PUBLIC_BASE_URL`, path-style flag) would follow the same shape and the same env-schema validation slot.

---

## 10. Future Bunny.net Integration Requirements

Bunny.net fits the architecture with **no seam redesign** — but one driver refactor:

- `r2.ts` currently hardcodes the R2 endpoint shape (`https://<account>.r2.cloudflarestorage.com/<bucket>/...`). Refactor into a **generic S3-compatible driver** (parameterized endpoint/region/bucket/path-style). That single change then covers **Bunny Storage** (S3-compatible API on regional endpoints), **AWS S3**, **Backblaze B2**, **Wasabi**, **MinIO**.
- **Bunny CDN** is a separate concern from storage (the brief's distinction is correct): a Pull Zone in front of the storage origin, managed via Bunny's HTTP API (`api.bunny.net`, AccessKey header) — config + **purge** endpoints, slotting into Section C as the first real CDN driver. (The R2 equivalent is zero-egress edge caching on the custom domain, already scaffolded via the 308 layer.)
- **Bunny Stream** could serve as the external video-processing provider for Section F, keeping transcoding off the VPS — a build-vs-buy decision, not an existing capability.
- All Bunny integration is **future work; nothing exists today.**

---

## 11. Recommended Phased Implementation Plan

| Phase | Content | Schema changes |
|---|---|---|
| **0 — Honest Status** | Overview + Storage Providers tabs: active mode, env validation results, connection test (GitHub-probe pattern), local disk usage (`statSync` walk), upload counts from audit log, `imagesCopied` surfaced. Immediate visibility, zero risk. | None |
| **1 — Registry + Library (read-only)** | `MediaAsset` table, `putUpload` instrumentation to auto-register, backfill script for existing assets, Media Library list/detail with reference-scan display. **No deletion anywhere.** | `MediaAsset` |
| **2 — Lifecycle (gated)** | Reference tracking complete → orphan detection → safe delete with password re-verification + typed confirmation + audit. Only after Phase 1. | `MediaAssetReference` (or refsJson) |
| **3 — CDN config + purge** | Delivery-URL settings; R2 flip assistant (preflight checklist + legacy-redirect status). | Setting entries |
| **4 — Image processing** | Upload-time `sharp` pipeline (resize/quality/WebP variants, EXIF strip), variant records on `MediaAsset`, processing config via Setting registry; heavy work stays request-scoped (small images) — queue infra only if volume demands. | Setting entries |
| **5 — Video/streaming** | Greenfield; provider decision (VPS ffmpeg vs Bunny Stream vs Mux) explicit; scheduler rail as the only background execution surface if self-hosted. | Phase-5 tables |
| **6 — Migration & maintenance** | Dry-run, checksum verification, idempotent copy, reconciliation, scheduled orphan sweep (new cron rail). | `MediaMigrationJob` |
| **Cross-cutting** | Generic S3 driver refactor + Bunny env set can land any time after Phase 0. | None |

---

## 12. Exact Files That Would Need Modification (when implementation is authorized)

| Change | Files |
|---|---|
| Nav + view registration | `src/components/admin/admin-shell.tsx` (icon import L6–49; component import ~L105; `NAV_GROUPS` L117–238; `VIEW_MAP` L247–292) |
| New admin UI | `src/components/admin/media-infrastructure.tsx` (+ directory split if >~1.5k lines) |
| New admin APIs | `src/app/api/admin/media-infra/**` (overview, providers/test, cdn, library, processing, monitoring, maintenance) |
| New services | `src/lib/media/{config,registry,stats,provider-test,migration}.ts` |
| Seam evolution | `src/lib/storage/index.ts` (+ optional `stat`/`delete` primitives, contract-preserving), `src/lib/storage/r2.ts` → generic S3 driver |
| RBAC | `src/lib/admin-caps.ts` (`ADMIN_CAPS` + `MFA_REQUIRED_CAPS`) |
| Types | `src/lib/types/api-contract.ts` |
| Schema (Phase 1+) | `prisma/schema.prisma` + migration |
| Settings | `src/lib/settings-registry.ts` (media group) |
| Env validation | `src/lib/config/env-schema.ts` (S3/Bunny vars) |
| Instrumentation | `src/app/api/admin/campaign-media/route.ts`, `src/lib/import/runner.ts` (registry writes), `src/lib/metrics.ts` (media `recordEvent`s) |
| CDN layer | `src/proxy.ts` (already redirect-ready; status exposure only) |

---

## 13. Existing Services That Should Be Reused Rather Than Rebuilt

1. **The storage seam + R2 driver + 308 redirect layer** — the core asset; do not duplicate it.
2. `admin-shell` nav/`VIEW_MAP` registration machinery.
3. The entire `ui-bits.tsx` kit (KpiCard, StatusChip, ConfirmDialog, TypingConfirm, DiffViewer, Pager, skeletons…).
4. `useApi/apiSend` client + `handle/ok/okPaged/ApiError` envelope + `_helpers` parsing + `getPagination`.
5. `requireCap`/MFA enrollment gate/`useAdminCaps` + the `proxy.ts` CSRF choke point.
6. `auditAdmin` + the Audit Log viewer with DiffViewer.
7. `SETTINGS_REGISTRY` + the settings PUT validation path.
8. **The PSP-vault secret pattern** (if credentials ever become runtime-managed).
9. **The GitHub connection-test pattern** (provider tests with staged probes, durable test rows, fresh-test-before-activation).
10. **The Update Center ops-module pattern** (status tiles, reason-recorded holds, poll-with-backoff, cap-hidden destructive actions, MFA-enforced unlocks).
11. The scheduler rail system + `/api/health/scheduler` heartbeat convention.
12. `recordEvent`/Prometheus metrics route.
13. The SSRF suite (`safe-fetch.ts`) for any future fetch-based provider ops.
14. The idempotent hash-addressed file naming (which makes Phase 6 migration nearly free today, while `public/uploads` still contains only `.gitkeep`).

---

## 14. Technical Risks and Dependencies

1. **Storage mode is read once per process** — any admin "provider switch" is an env+restart operation unless the seam gains per-request resolution; the UI must not imply live switching.
2. **No queue infrastructure** — background processing must ride the 30-second scheduler rails or stay inline; image-processing bursts during import spikes remain request-path work.
3. **Registry backfill is fuzzy** — the DB holds URL strings across ≥12 tables (plus external URLs and placeholders); backfill can register local files, but external URLs have no bytes/mime to record without fetching.
4. **Safe deletion depends on reference tracking that does not exist** — hard dependency ordering Phase 2 after Phase 1 (the brief's own guard).
5. **Bundle ceiling** — admin is one lazy chunk; the module must split files (affiliate pattern) before approaching update-center's ~2,850 lines.
6. **GDPR/bloat wrinkle** — base64 evidence/POD inside Postgres rows (up to ~6 MB per return, ~1.2 MB per POD event) is the brief's "Base64 media accumulation inside Postgres" made real; monitoring should expose it before any migration tooling tries to move it. Also: `ReturnRequest.evidenceJson` buyer photos survive account deletion (plain-string `shopperId`, no FK).
7. **Single destructive-cap surface** — the password re-verification + MFA + typed-confirmation ladder exists but has only two live exemplars; each new destructive action needs the full ladder wired deliberately.
8. **The `ads.platform.*` plaintext-token counter-example** — the module must not copy it; secrets stay env- or vault-pattern.

---

## Final Verdict

The proposed architecture —

> Admin Media Infrastructure UI → Media Infrastructure API → Media Configuration Service → Central Media Storage Service → pluggable drivers (Local / Bunny / R2 / S3-compatible) → External Media Storage, with separate services for CDN config, media registry, image processing, video processing, background jobs, and monitoring —

**is compatible with the repository as-is** and maps cleanly onto its conventions, with two honest caveats:

1. **Provider *selection* is currently deploy-time env, not runtime admin state.**
2. The Media Library, monitoring, and migration tabs all depend on a **media registry that does not exist yet** — the critical-path schema addition.

**Phase 0 (status + provider test + disk usage) is achievable with zero schema changes and immediate operator value.**

No implementation will begin until the operator reviews this assessment and authorizes it separately.
