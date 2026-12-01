# PREVIEW_STABILITY_ROLLBACK.md

Exact recovery procedure if the new architecture introduces a regression. Everything is reversible; the platform gateway (:81, root-owned) was NEVER modified, so no Caddy route needs restoring.

---

## 1. Files changed by this task

**Modified (tracked):**

| File | Change |
|---|---|
| `package.json` | `dev` script: added `ensure-preview-stack` step + `-H 127.0.0.1 -p "${SM_DEV_PORT:-3002}"`; NEW scripts `build:preview`, `preview:start`, `preview:stop`, `preview:status` |
| `src/app/layout.tsx` | watchdog: fixed reload gap → exponential backoff with jitter (5/10/20/40 s), budget unchanged |
| `src/components/app-root.tsx` | added `window.__APP_HYDRATED__` marker + milestones timestamp (same boot effect) |
| `src/proxy.ts` | opaque-origin CORS accommodation now also active when `PREVIEW_OPAQUE_COMPAT=1` (preview process only; dev rule unchanged) |
| `src/lib/shipping.ts` | ADDED `quoteRatesFor` / `eddWindow` / `ShippingRateOption` (missing exports the quote route imported; no existing export changed) |
| `src/app/api/store/orders/[id]/shipping/quote/route.ts` | select re-aligned to the real Prisma schema (weight via `parcelWeightForItems`, booked via `shipment` relation) |
| `src/components/admin/campaigns.tsx` | type-safe field mapping to authoritative lib types (lib/server untouched) |
| `scripts/dev-supervisor.sh` | probe/respawn targets :3002 (dev moved) |

**Added (new files):** `src/instrumentation-client.ts`, `scripts/start-preview.ts`, `scripts/ensure-preview-stack.ts`, `scripts/ensure-preview-secrets.ts`, `scripts/preview-supervisor.sh`, `.next-preview/` (build output, untracked), `scripts/tmp/preview-harness.html` (test harness, gitignored dir), the four PREVIEW_*.md documents.

**Environment:** `.env` gained a marked block appended by `ensure-preview-secrets.ts` (sandbox values for `MFA_ENCRYPTION_KEY`, `IMPORT_TOKEN_ENC_KEY`, `ORDER_ACCESS_SECRET`, `EMAIL_OTP_SECRET`, `EMAIL_PROVIDER`, `RESEND_API_KEY`, `EMAIL_FROM`).

## 2. Stop the new preview stack (keep dev running)

```bash
bun run preview:stop          # stops supervisor + preview server on :3000
```

The IDE preview will then show the gateway's error page until the preview is started again (dev keeps working on :3002).

## 3. Return dev to port :3000 (pre-task layout)

```bash
bun run preview:stop                       # free :3000
# restart the dev server on the original port:
SM_DEV_PORT=3000 bun run dev               # one-off, current shell
# — or permanently: edit package.json "dev" and change
#   `-p "${SM_DEV_PORT:-3002}"` back to `-p 3000` (and remove the
#   ensure-preview-stack step if you also want the old script exactly).
```

## 4. Restore the previous startup scripts exactly

- `package.json` → `git checkout -- package.json` (restores the pre-task `dev` script verbatim).
- `scripts/dev-supervisor.sh` → `git checkout -- scripts/dev-supervisor.sh`.
- All other tracked changes revert the same way: `git checkout -- <file>` per file (list in §1), or `git stash` the working tree.
- Untracked new files: delete `scripts/start-preview.ts`, `scripts/ensure-preview-stack.ts`, `scripts/ensure-preview-secrets.ts`, `scripts/preview-supervisor.sh`, `src/instrumentation-client.ts`, and the `.next-preview/` directory if desired.
- `.env`: remove the marked block (the comment line names the whole block) — the dev server ignores those keys anyway.

## 5. Watchdog / proxy / client changes

If ONLY the watchdog cadence or opaque-origin accommodation needs reverting (not the architecture):

- `src/app/layout.tsx`: replace `backoffGapFor(attempt + 1)` in the stuck-load branch with the old `MIN_RELOAD_GAP_MS` check (constant still present).
- `src/proxy.ts`: change `opaquePanelOrigin` back to `process.env.NODE_ENV !== "production" && normalizedOrigin === "null"`.
- `src/components/app-root.tsx` / `src/instrumentation-client.ts`: diagnostic-only additions — harmless to keep; delete the file + the marker block to remove entirely.

## 6. Notes

- The platform gateway and mini-services (chat hub :3003, scheduler :3005) were never modified — nothing to restore there.
- The scheduler's DEV_SUPERVISOR respawn spawns `bun run dev`; under the new layout that brings up both tiers; under a rolled-back layout it behaves exactly as before.
- The `.next-preview` build can be deleted at any time; `bun run build:preview` recreates it (~30 s).
- Old logs retained: `dev.log`, `preview.log`, `supervisor.log`, `dev-supervisor.log`, plus the pre-task artifacts (`HOMEPAGE-CONTENT-AUDIT.md`, `Issue1.md`) remain in the repo root for evidence.
