# Bunny.net Storage + CDN — Operator Configuration Guide

**Phase 2A (2026-12-20). Scope: introduce and VERIFY the Bunny.net storage provider as the third driver in the Central Storage Abstraction. This guide covers console-side configuration and connection testing only. Production activation (the `STORAGE_MODE=bunny` flip) is a separate, later authorization — do NOT flip it as part of this phase.**

---

## 0. Non-negotiable credential rules (read first)

1. **Never** put any Bunny credential in source code, in a chat message, in a screenshot, in a commit, or in a file that is tracked by Git. The four `BUNNY_*` values live ONLY in the server environment (`.env` on the webhost — never committed; the repo's `.env.example` documents the names without values).
2. The application uses **two different secrets, and confusing them is the #1 failure mode**:
   - **Storage Zone password** — what this app actually authenticates with. Per-zone, lives under the Storage Zone's *FTP & API Access* screen. This is the value for `BUNNY_STORAGE_PASSWORD`.
   - **Global account API key** — the top-level key under Account Settings. **The app never uses it.** It can read/write EVERY storage zone and change account-wide settings. If you paste it into `BUNNY_STORAGE_PASSWORD`, the Storage API will answer **401** (and the admin connection test will say exactly that).
3. If a credential may have leaked (chat, screenshot, ticket), rotate it in the Bunny console immediately — Storage Zone password can be regenerated per zone — then re-run the connection test from the admin console.
4. The password is sent ONLY as the server-side `AccessKey` request header. It is never in any URL, never `NEXT_PUBLIC`, never logged, never echoed in an API response, never stored in the media registry. All admin surfaces show **presence only** ("set (hidden)").

---

## 1. Console walkthrough (13 steps)

> Console navigation labels can shift as Bunny updates its UI; the object names below (Storage Zone, Pull Zone, origin, region) are the stable concepts.

1. **Sign in** to the Bunny dashboard (dashboard.bunny.net). Billing requires a top-up or a payment method — Storage Zones cannot be created on a zero-balance account.
2. **Storage → Create Storage Zone.** Name it exactly what you will put in `BUNNY_STORAGE_ZONE` — the name is part of every Storage API URL (`https://<region-host>/<zone-name>/uploads/…`). Recommended: `nomofee-uploads`.
3. **Pick the primary region `SG` (Singapore).** The deployment audience is Malaysia/Singapore; Singapore is the closest Bunny storage region. The code accepts `de, uk, ny, la, sg, se, br, jh, syd` — the region code maps to a FIXED storage host (e.g. `sg` → `sg.storage.bunnycdn.com`); the app derives the host from the code and rejects everything else, so arbitrary endpoints are structurally impossible.
4. Wait for zone creation to finish (usually seconds). Note the zone **name** shown in the list — that exact string is `BUNNY_STORAGE_ZONE`.
5. Open the zone → **FTP & API Access** (or *Authentication* in older layouts). The **password** shown/generated here is `BUNNY_STORAGE_PASSWORD`. Regenerate it now if it is old or shared. Do NOT touch the read-only password variant for other tooling.
6. Do not enable multi-region replication in this phase (single primary region keeps the driver's model simple; replication is a later, separately authorized decision).
7. **CDN → Add Pull Zone.** Name it (e.g. `nomofee`). Origin type: **Storage Zone** — select the zone created above.
8. Enable/keep **Origin Storage Zone** connectivity (the Pull Zone reads directly from the Storage Zone — Bunny's zero-egress path; no origin URL to configure).
9. The Pull Zone gets a hostname of the form `<name>.b-cdn.net` with free TLS. Decide the origin to use as `BUNNY_CDN_BASE_URL`:
   - `https://nomofee.b-cdn.net` (fine for verification phases), or
   - a **custom media domain** you connect to the Pull Zone (e.g. `https://media.yourdomain.com`) — recommended at production time for branding + cache headers you fully control. The value must be **absolute https**; the app rejects `http://` origins at boot.
10. In the Pull Zone, leave **Enable Smart Cache** / standard caching as default for now. Edge-cache tuning (Cache-Control edge behaviors, stale handling, purge strategy) is deliberately deferred — the app uploads immutable-named objects (uuid/hash-addressed filenames, never rewritten), so any cache duration is safe against staleness. Tuning is a later phase with real traffic data.
11. Nothing else needs console-side setup. The app never uses the S3-compatible endpoint (it is in public preview and deliberately NOT part of this phase) — leave it disabled/ignored.
12. Set the four server env vars on the webhost (see §2), restart the Node process, and watch the boot log: with `STORAGE_MODE` still `local`, NOTHING changes at runtime (the Bunny vars are only validated for shape when `STORAGE_MODE=bunny`).
13. Run the admin **Media Infrastructure → Storage Providers → Bunny.net → Test Bunny connection** sequence (see §3). That is the actual acceptance gate of this phase.

---

## 2. Environment variables (server-only)

| Variable | Value | Notes |
| --- | --- | --- |
| `BUNNY_STORAGE_ZONE` | `nomofee-uploads` | exact Storage Zone **name** |
| `BUNNY_STORAGE_PASSWORD` | (zone password) | from the zone's FTP & API Access screen — **NOT** the account API key |
| `BUNNY_STORAGE_REGION` | `sg` | fixed table: `de uk ny la sg se br jh syd` |
| `BUNNY_CDN_BASE_URL` | `https://nomofee.b-cdn.net` | absolute https, Pull Zone hostname (or custom media domain) |
| `STORAGE_MODE` | leave as-is (`local`) | **do not flip in this phase** |

Validation behavior: boot-time shape validation names any missing/malformed variable (never its value). With `STORAGE_MODE=bunny` set but a variable missing, boot **fails loudly in production** (dev: warn) — there is no silent fallback to `local`. While `STORAGE_MODE` is anything else, the Bunny vars are simply dormant.

---

## 3. The staged connection test (the phase's acceptance gate)

Admin console → **Media Infrastructure → Storage Providers → Bunny.net → Connection test**. Default run is read-only; tick **Include write probe** to exercise the full path.

| Stage | What runs | What it proves |
| --- | --- | --- |
| 1 · config | env presence + region in fixed table + https CDN URL | names-only diagnostics |
| 2 · auth | read-only `GET` zone listing with the `AccessKey` header | the zone password is valid **and** it is a zone password (not the account key) |
| 3 · write | 1-byte PUT under `uploads/media-infra-probe/`, then storage GET byte-verified | upload path + retrieval |
| 4 · cdn | GET the probe through the Pull Zone URL | **CDN delivery** — storage success alone never claims this |
| 5 · delete | DELETE the exact probe key + a follow-up GET that must 404 | clean cleanup, nothing left behind |

Results map to the state ladder the admin UI shows on the Bunny card and the Overview board:

`Not Integrated → Not Configured → Configured → Storage API Verified → CDN Unverified → CDN Operational` (with `Connection Failed` / `CDN Not Configured` as the honest failure states).

**A `Storage API Verified` state is NOT `CDN Operational`.** Only a write-probe test that passes stage 4 moves the ladder to CDN Operational. Storage and CDN are separate facts — never merge them mentally or operationally.

The probe object contains one byte (`"o"`), lives under `uploads/media-infra-probe/`, and the test deletes ONLY the exact key it generated. If cleanup ever fails, the exact key is printed — remove it by hand (it contains no sensitive data).

---

## 4. What the driver actually does (for your mental model)

- Uploads: `PUT https://<region-host>/<zone>/uploads/<sub>/<uuid-name>` with the zone password header, the real `Content-Type`, and an uppercase SHA-256 `Checksum` header. Bunny's documented success code is `201`.
- Public URLs: **always `BUNNY_CDN_BASE_URL` + storage key** (the Pull Zone). The Storage API endpoint is never exposed as a media URL.
- Objects use the same `uploads/<sub>/<name>` key convention as the R2 driver, so the single legacy `/uploads/**` redirect layer (the Node proxy 308, or the nginx `.htaccess`/RedirectMatch line on Passenger hosts) maps old site-relative URLs onto Bunny keys with the same one-liner already documented for R2.
- No `Cache-Control` is sent on upload (Bunny's native Storage API does not document honoring upload-time Cache-Control; edge caching is governed by the Pull Zone — and immutable object names make that safe regardless).
- Nothing is ever deleted by the application (the probe's own key is the sole exception, inside the connection test).
- The storage driver never touches the database; registration in the Central Media Registry happens one layer above it (upload → key + Pull-Zone URL → `MediaAsset` row with `storageProvider: "bunny"`).

---

## 5. Failure triage (fast table)

| Symptom | Most likely cause | Fix |
| --- | --- | --- |
| Test stage 2 → `HTTP_401` | account API key used as zone password, or wrong zone name | re-copy the **zone** password from FTP & API Access; check the zone name string |
| Stage 2 → `HTTP_404` | zone name typo or wrong region host | verify `BUNNY_STORAGE_ZONE` + `BUNNY_STORAGE_REGION` |
| Stage 2 → `UNREACHABLE` | DNS/network/TLS from the webhost | check egress/firewalls to `sg.storage.bunnycdn.com` |
| Stage 3 → `WRITE_FAILED` | password is a READ-ONLY password, or zone quota/billing lapsed | regenerate/verify the full zone password; check account billing |
| Stage 4 → `CDN_UNVERIFIED` (storage OK) | Pull Zone not linked to the zone, wrong hostname in `BUNNY_CDN_BASE_URL`, or propagation delay | re-check the Pull Zone origin; retry after a minute — never treat this state as operational delivery |
| Card shows `CDN Not Configured` | `BUNNY_CDN_BASE_URL` unset while other vars are set | set the Pull Zone origin var |
| Boot refuses with `STORAGE_MODE=bunny requires …` | a variable is missing/empty | set all four; the message names them |

---

## 6. Explicitly out of scope in Phase 2A (do not do these)

- **Do not flip `STORAGE_MODE=bunny` in production.** Provider activation is a deploy-day decision requiring separate authorization (the flip changes where every new upload lands).
- **Do not migrate existing files.** No bytes move in this phase. The local filesystem and Cloudflare R2 paths are untouched and still fully supported.
- **Do not use the S3-compatible endpoint.** It is in public preview; the app uses the native HTTP Storage API only.
- **Do not share credentials anywhere** outside the server env store (see §0).
- Edge-cache tuning, purge automation, multi-region replication, and Bunny Stream/video remain future, separately-authorized work.
