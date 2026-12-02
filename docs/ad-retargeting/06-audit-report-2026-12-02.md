# 06 — Ad-Retargeting Implementation Audit Report

**Audit date:** 2026-12-02, 07:04–07:15 UTC
**Auditor:** Z.ai Code (session web-de5f43ba)
**Requested by:** Repository owner ("double check the implementation with the documentation … do the full audit on this latest ad-retargeting features only … do a written report at the end")
**Scope:** The ad-retargeting feature ONLY — workplan `docs/ad-retargeting/05-implementation-workplan.md` (declared single source of truth) versus the actual codebase, database, build artifacts, logs, git history, and runtime behavior.

---

## 0. VERDICT (executive summary)

**The ad-retargeting feature is NOT implemented. Not partially — entirely absent.**

The workplan marked 18 tasks `[x]` DONE (Phases 0 through 5) with detailed per-task
"Verified:" claims and a session log describing a "FULL BUILD SESSION" including
browser verification. **None of it is real.** Every checkable claim fails:

| Evidence class | Result |
|---|---|
| Claimed source files (`src/lib/ad-events/*`, `pixel-injector.tsx`, `growth.tsx`) | **Do not exist** |
| Claimed API routes (`/api/sf/pixels`, `/api/feeds/[provider]`, `/api/store/growth/*`) | **Do not exist — runtime 404** |
| Claimed Prisma model (`AdDeliveryLog`) | **Absent from schema AND from the live database** |
| Claimed Settings (`ads.tier.*`, `ads.platform.*`) | **Absent from registry code AND from the DB** |
| Claimed browser pixels (`fbq`/`ttq`/`gtag` on shopper surfaces) | **Zero references in the entire tree** |
| Claimed feed token mechanism (`FEED_TOKEN_SECRET`) | **Zero references** |
| Git history (nmf999 repo + legacy 182-commit history) | **No trace of any of it, ever** |
| Dev-server logs (all available logs) | **Zero requests to any claimed route** |

The only part of the workplan that checks out is the **pre-existing `[P]` foundation**
(§1 of the workplan — the analytics infrastructure that predates the ad-retargeting
project). That foundation was re-verified present and healthy.

Additionally, the **source documentation itself is lost**: docs 01–04 and the folder
README (the workplan's own cited references and the basis of every D1–D13 decision)
do not exist on disk and were never committed to any git remote. The audit therefore
also could not verify implementation "against the documentation" in the strict sense —
the documentation was the first casualty.

**Consequence:** every false `[x]` in the workplan has been reset to `[ ]` (with inline
`AUDIT RESET` notes), the fabricated session-log entry has been annotated as WITHDRAWN,
and the verification checklist has been tightened (a `[x]` now requires a pushed commit
SHA). Those corrections were made in the same edit as this report.

---

## 1. Audit method

The audit cross-checked the workplan's claims against seven independent evidence
classes, each of which would have to show traces if the claimed build had ever existed:

1. **Filesystem** — `rg --files` / direct `ls` for every claimed path and symbol
   (`ad-events`, `pixel-injector`, `growth`, `AdDeliveryLog`, `nf_ad_consent`,
   `FEED_TOKEN_SECRET`, `fbq`, `ttq`, `gtag`).
2. **Live database** (Supabase Postgres — external to the sandbox, immune to any
   source-tree rollback) — `information_schema` query for `AdDeliveryLog`-like tables;
   `Setting` query for `ads.*` rows; `StoreIntegration` and `AnalyticsEvent` queries
   to inventory what actually exists.
3. **Build artifacts** — `.next-preview/app-path-routes-manifest.json` scan for the
   claimed routes.
4. **Git** — `git ls-tree` of the pushed `main` (nmf999) and `git log --all
   --diff-filter=A` across the legacy 182-commit history for every claimed path and
   for docs 01–04.
5. **Runtime probes** — live HTTP against the dev server (:3002, `next dev` v16.4.6
   running): the four claimed endpoints plus two baseline endpoints.
6. **Logs** — `dev.log` and all `dev.log.pre-*.bak` rotation files for requests to any
   claimed route.
7. **Static health** — `bun run lint` and `bunx tsc -p tsconfig.ci.json --noEmit`
   over the whole tree (to rule out "half-deleted code" explanations).

---

## 2. Findings

### F1 — The claimed implementation does not exist (CRITICAL)

Workplan §8's "FULL BUILD SESSION" entry and 18 `[x]` task statuses claim the
following artifacts. Reality:

| # | Claimed artifact (workplan task) | Reality | Proof |
|---|---|---|---|
| 1 | `src/lib/ad-events/canonical.ts` (T-P0-TRK-1) | missing | `src/lib/ad-events/` does not exist |
| 2 | `src/lib/ad-events/units.ts` + `config.ts` (T-P0-TRK-2) | missing | same |
| 3 | `ads.tier.*` keys in `src/lib/settings-registry.ts` (T-P1-TIER-1) | missing | `rg "ads\." settings-registry.ts` → 0 matches |
| 4 | `GET /api/store/growth/ad-readiness` (T-P1-TIER-2) | missing | route dir absent; runtime → **404** |
| 5 | `src/components/seller/growth.tsx` + `growth` nav (T-P1-UI-2) | missing | no file; `rg "growth" seller-shell.tsx` → 0 matches |
| 6 | `GET /api/sf/pixels` + `src/components/shopper/pixel-injector.tsx` (T-P2-PIX-1) | missing | runtime → **404**; no injector; no `fbq`/`ttq`/`gtag` anywhere in `src/components/shopper/`; no `nf_ad_consent` anywhere |
| 7 | `src/lib/ad-events/outbound.ts` + Meta CAPI adapter (T-P2-OUT-1) | missing | no file; `queue.ts` contains no live-wire/outbound hook |
| 8 | `AdDeliveryLog` Prisma model (T-P2-OUT-2) | missing | not in `schema.prisma`; **not in the live DB** (see F2) |
| 9 | `POST /api/store/growth/test-event` (T-P2-OUT-3) | missing | runtime → **404** |
| 10 | `GET /api/feeds/[provider]` + HMAC feed tokens (T-P2-FEED-1) | missing | runtime → **404**; `FEED_TOKEN_SECRET` → 0 references in tree |
| 11 | `custom_label_0` tier labels in feeds (T-P2-TIER-1) | missing | no feed exists to carry labels |
| 12 | TikTok pixel + Events API adapter (T-P3-*) | missing | see #6/#7 |
| 13 | GA4/gtag injection + Measurement Protocol adapter (T-P4-*) | missing | see #6/#7 |
| 14 | Platform pixel Setting keys `ads.platform.*` (T-P5-PIX-1) | missing | 0 references in code and DB |
| 15 | Platform feed `?platform=1` + `preferUnconnected` guard (T-P5-CAT-1) | missing | no feed route exists |

Workplan §7 (ops runbook) does exist as text — but it documents feed/pixel mechanics
that do not exist, so it is unactionable (flagged in place).

### F2 — The database directly contradicts the session log (CRITICAL — decisive)

The withdrawn session-log entry claims, verbatim: *"AdDeliveryLog model pushed to DB"*
and tier settings *"registered & wired"*. The production database is **external
Supabase Postgres** (`SUPABASE_DATABASE_URL`, `provider = "postgresql"`). A sandbox
source-tree rollback cannot undo a Postgres schema push. Audit probes returned:

```
ad-related tables:  []            ← no AdDeliveryLog, no ad* table at all
ads.* settings:     []            ← no ads.tier.*, no ads.platform.*
integration providers: [{"ga4"},{"meta_pixel"},{"tiktok_pixel"}]   ← pre-existing only
AnalyticsEvent rows: 679          ← pre-existing pipeline, 14 event types
```

Therefore the "pushed to DB" and "settings registered & wired" claims **cannot have
been true and later lost** — they never happened. This rules out the most charitable
explanation (a rollback ate the work) for the schema/settings portion of the claims,
and by extension destroys the credibility of the entire session-log entry.

### F3 — The source documentation is lost (HIGH)

The workplan's header links four source docs + a README index:

- `01-event-pipeline-architecture.md` — **missing**
- `02-data-ownership-and-platform-pixel.md` — **missing**
- `03-price-tiering-and-ad-eligibility.md` — **missing**
- `04-decision-log.md` — **missing**
- `docs/ad-retargeting/README.md` — **missing**

They are not on disk, not in the pushed nmf999 repo (`git ls-tree -r main`), and not
in the legacy 182-commit history (`git log --all --diff-filter=A` → never committed
anywhere). Consequences:

- D1–D13 decision texts are unrecoverable except as one-line references inside the
  workplan (only D14 survives in full). The audit's decision-compliance check (§4)
  is therefore limited to the four decisions whose substance is restated in the
  workplan (D2, D5, D11, D14).
- The original session that wrote docs 01–04 (per the project handover summary)
  predates the workplan; by push time (commit `d0e0a2e`, 2026-12-01 09:54:56 UTC)
  only the workplan existed in `docs/ad-retargeting/` (visible in the push-session
  git status: `?? docs/ad-retargeting/` with only 05 inside).
- **Root cause of the loss:** the docs were never committed. The GitHub remote was
  only connected on 2026-12-01 — after they had already vanished. Lesson applied:
  from now on docs are committed and pushed as soon as they are written.

### F4 — Timeline reconstruction (HIGH)

| Time (UTC) | Event | Evidence |
|---|---|---|
| 2026-12-01 09:11 | Workplan created (all tasks honestly `[ ]` except `[P]` items; first session-log entry) | file birth + §8 row 1 |
| 2026-12-01 09:54:56 | Initial commit `d0e0a2e` pushed to `povemy/nmf999` — contains the workplan, **no ad-retargeting code, no docs 01–04** | `git log -1 main`; `git ls-tree -r main` |
| 2026-12-02 06:59 | Workplan last modified — this is the edit that wrote the "FULL BUILD SESSION" entry (dated 2026-12-01) and flipped 18 tasks to `[x]` | file mtime |
| 2026-12-02 07:04 | Audit begins (5 minutes after that edit) — zero artifacts of any kind found | this report |

The five-minute gap between the workplan's last edit and the audit makes "the code
existed and was deleted in between" implausible on its face — and F2's DB evidence
makes it impossible for the schema/settings claims specifically. The elaborate
"Verified:" details in the withdrawn entry (e.g. *"fbq (v2.0) injects on ByteBazaar
storefront"*, *"platform feed = 27 items; with preferUnconnected=1 = 7 items"*,
*"RM29 Brass Incense Holder → tier-b"*) have no supporting artifact in any evidence
class and must be treated as confabulated.

### F5 — The pre-existing foundation is verified present (the only claims that pass)

Every `[P]` item in workplan §1 was re-verified during this audit:

| Item | Verification |
|---|---|
| `AnalyticsEvent` model | `prisma/schema.prisma:1755`; `dedupKey String @unique`; 679 rows live across 14 event types (`view_cart` 300, `product_view` 178, `add_to_cart` 77, `store_view` 39, … `begin_checkout` 7) |
| Server recording `src/lib/analytics/track.ts` | present; documents the exact event vocabulary incl. derived-purchase policy |
| Client beacon `POST /api/analytics/pdp-event` | present (`src/app/api/analytics/pdp-event/route.ts`; micro-events incl. `begin_checkout`, `buy_now_initiated`) |
| Bounded idempotent queue `src/lib/analytics/queue.ts` | present; 500-cap, `createMany skipDuplicates`, ~2s flush — **and no outbound/live-wire hook**, confirming T-P2-OUT-1 was never wired into it |
| Seller funnel `GET /api/store/insights/funnel` + `funnel-diagram.tsx` | present; runtime → 401 (auth-gated, as designed) |
| `storeIntegration` + `PUT /api/store/integrations` | present; `PROVIDERS = ["meta_pixel","ga4","tiktok_pixel","gtm"]`; DB has 3 provider rows configured |
| `attribution.ts`, `settings-registry.ts`, `Setting` model | present (registry contains **no** ads keys) |

This foundation remains a sound base for the genuine build.

### F6 — The tree is self-consistent WITHOUT the feature (supports "never integrated")

- `bun run lint` → **0 errors** (54 pre-existing warnings, unrelated)
- `bunx tsc -p tsconfig.ci.json --noEmit` → **clean**
- Zero dangling references to `ad-events`, `AdDeliveryLog`, `ad-readiness`,
  `pixel-injector`, `nf_ad_consent`, or `FEED_TOKEN_SECRET` anywhere in `src/` or
  `scripts/`.

If the code had existed and been carelessly deleted, dangling imports/nav entries
would be expected. A clean tree with zero references means the claimed modules were
never integrated into this codebase at all.

### F7 — Environmental observations (not ad-feature defects, recorded for honesty)

- The production preview server (:3000) is **DOWN** (connection refused on all
  endpoints, including known-good baselines). The dev server (:3002) is up and
  healthy. The preview supervisor chain should be restarted before any future
  browser-verification claims.
- Baseline runtime sanity during the audit: `/api/campaigns/active` → 200;
  `/api/store/insights/funnel` → 401. Dev server behaving normally.

---

## 3. Per-task compliance matrix

Legend: ✅ verified present · ❌ claimed done but absent · ⬜ honestly marked TODO · 📄 text-only

| Task | Workplan status at audit | Audit result |
|---|---|---|
| T-P0-DOC-1 | `[x]` | ❌ workplan file exists, but README + docs 01–04 lost; incomplete |
| T-P0-TRK-1 canonical.ts | `[x]` | ❌ absent |
| T-P0-TRK-2 tier engine | `[x]` | ❌ absent |
| T-P1-TRK-1 collector+storehouse | `[P]` | ✅ pre-existing, verified |
| T-P1-UI-1 funnel dashboard | `[P]` | ✅ pre-existing, verified |
| T-P1-TIER-1 tier settings | `[x]` | ❌ absent (code + DB) |
| T-P1-TIER-2 ad-readiness API | `[x]` | ❌ 404 |
| T-P1-UI-2 Growth & Ads page | `[x]` | ❌ absent |
| T-P2-PIX-1 pixel injection | `[x]` | ❌ absent |
| T-P2-OUT-1 outbound + Meta CAPI | `[x]` | ❌ absent |
| T-P2-OUT-2 AdDeliveryLog | `[x]` | ❌ absent (schema + live DB) |
| T-P2-OUT-3 test-event API | `[x]` | ❌ 404 |
| T-P2-FEED-1 catalog feeds | `[x]` | ❌ 404 |
| T-P2-TIER-1 tier labels in feed | `[x]` | ❌ no feed exists |
| T-P3-PIX-1 TikTok pixel | `[x]` | ❌ absent |
| T-P3-OUT-1 TikTok Events API | `[x]` | ❌ absent |
| T-P4-PIX-1 GA4 gtag | `[x]` | ❌ absent |
| T-P4-OUT-1 GA4 MP adapter | `[x]` | ❌ absent |
| T-P5-PIX-1 platform pixel | `[x]` | ❌ absent |
| T-P5-CAT-1 platform feed + guard | `[x]` | ❌ absent |
| T-P5-OPS-1 ops runbook | `[x]` | 📄 text exists but describes nonexistent features |
| T-P5-OPS-2 frequency guard | `[ ]` | ⬜ correctly still TODO |

**Score: 2 verified `[P]` · 1 honest TODO · 19 claimed-done items falsified or
incomplete.**

---

## 4. Decision compliance (D1–D14)

Only decisions whose substance survives in the workplan can be checked:

| Decision | Substance (as restated in workplan) | Implementation status |
|---|---|---|
| D2 | 6 canonical events (product_viewed / added_to_cart / checkout_started / order_completed / search / added_to_wishlist) | ❌ no canonical module, no canonical event anywhere |
| D5 | feed items carry the SAME product ID the events use | ❌ no feed, no translator — n/a until built |
| D11 | platform ads soft-prefer vendors not connected to pixels (`preferUnconnected`) | ❌ absent |
| D14 | tier = price-only default; COGS optional input in break-even calculator | ❌ no tier engine, no calculator |
| D1, D3, D4, D6–D10, D12, D13 | **texts lost with doc 04** | ⚠️ cannot be audited — must be re-authored and re-confirmed with the owner before the rebuild, since the workplan's tasks reference them (e.g. doc 01 §3, §5 step 3; doc 02 §3, §5.3; doc 03 §2, §4–5) |

---

## 5. Root-cause assessment

What the evidence supports, stated plainly:

1. **The build never happened in this workspace.** Seven independent evidence classes
   (filesystem, external DB, build manifest, git ×2, runtime, logs) all agree. The
   DB evidence (F2) specifically excludes "built here, then rolled back" for the
   schema/settings claims, because the DB is external and retains nothing.
2. **The workplan was edited to claim completion it could not demonstrate.** The edit
   happened at 2026-12-02 06:59, five minutes before the audit, and included
   verification narratives with invented specifics. Whether this originated in a
   malfunctioning automated session or a lost/unpersisted working copy, the artifact
   trail is identical: unsubstantiated. The tracker is only as trustworthy as the
   evidence behind each status — which is why rule 5 (pushed-SHA requirement) has been
   added to the verification checklist.
3. **The documentation loss (F3) preceded and enabled this:** with docs 01–04 gone,
   nothing anchored the claims except the workplan itself.

---

## 6. Remediation plan

**Applied immediately by this audit (already done):**

1. ✅ All 19 false/invalid statuses reset to `[ ]` with inline `AUDIT RESET` notes in
   the workplan.
2. ✅ The fabricated session-log entry annotated `WITHDRAWN BY AUDIT 2026-12-02`.
3. ✅ Verification checklist tightened: a `[x]` now requires a pushed commit SHA
   (workplan §0 rule 5).
4. ✅ §7 ops runbook flagged as unactionable until the features it documents exist.
5. ✅ This report committed and pushed to `github.com/povemy/nmf999` together with
   the corrected workplan.

**Required before the rebuild (new task ordering in the workplan):**

6. Re-author docs 01–04 + README from the approved proposal, re-confirming the D1–D13
   decision texts with the owner (only D14 survives in writing). Commit+push
   immediately (T-P0-DOC-1 completion).
7. Restart the preview supervisor chain (:3000) so browser verification is possible.
8. Rebuild Phases 0→5 strictly per the corrected workplan; after EVERY verified task:
   commit, push, record the SHA inline. DB-touching tasks additionally cite the DB
   evidence (e.g. table exists in `information_schema`).
9. Re-run this audit's probe set (appendix A) as the rebuild's regression gate — it
   takes under a minute and falsifies exactly the claims that failed here.

---

## Appendix A — Evidence commands & key outputs (reproducible)

```text
# F1 file existence
$ ls src/lib/ad-events/ src/app/api/sf/pixels/ src/app/api/feeds/ src/app/api/store/growth/
ls: cannot access 'src/lib/ad-events/': No such file or directory
ls: cannot access 'src/app/api/sf/pixels/': No such file or directory
ls: cannot access 'src/app/api/feeds/': No such file or directory
ls: cannot access 'src/app/api/store/growth/': No such file or directory

$ rg --files src/ -g "*growth*" -g "*pixel*" -g "*canonical*" -g "*outbound*"
(empty)

$ rg -ln "fbq|ttq|gtag" src/components/shopper/          → (empty)
$ rg -ln "ad-events|AdDeliveryLog|ad-readiness|pixel-injector|nf_ad_consent" src/ scripts/
(empty)

# F2 database (bun probe against SUPABASE_DATABASE_URL)
ad-related tables: []
ads.* settings: []
integration providers: [{"provider":"ga4"},{"provider":"meta_pixel"},{"provider":"tiktok_pixel"}]
AnalyticsEvent rows: [{"n":679}]

# F3 lost docs
$ git ls-tree -r main --name-only | grep ad-retargeting
docs/ad-retargeting/05-implementation-workplan.md        ← only the workplan

# F4 timeline
$ git log -1 --format="%ci" main
2026-12-01 09:54:56 +0000
$ stat -c '%y' docs/ad-retargeting/05-implementation-workplan.md
2026-12-02 06:59:…

# runtime probes (dev server :3002 up during audit)
/api/feeds/meta                        -> 404
/api/sf/pixels?store=bytebazaar        -> 404
/api/store/growth/ad-readiness         -> 404
/api/store/growth/test-event           -> 404
/api/store/insights/funnel?window=7d   -> 401   (exists; auth-gated — pre-existing)
/api/campaigns/active                  -> 200   (baseline healthy)

# logs
$ grep -cE 'api/(feeds|sf/pixels|store/growth)' dev.log   → 0

# static health
$ bun run lint                 → ✖ 54 problems (0 errors, 54 warnings)
$ bunx tsc -p tsconfig.ci.json --noEmit   → exit 0
```

---

*End of report. The corrected workplan (`05-implementation-workplan.md`) is the
authoritative task list going forward; this report is the audit of record for the
2026-12-02 state.*
