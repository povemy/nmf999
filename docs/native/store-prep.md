# Store Submission Prep (G5.5) — App Store + Google Play

Operator-day runbook for taking the Capacitor native shell (G5.1–G5.4) from
"builds on emulator/simulator" to "in review on both stores". Roadmap slot:
GROUNDWORK-ROADMAP.md §G5 task G5.5 (privacy manifest / nutrition labels,
icons, signing, internal track / TestFlight). Build and run mechanics live in
`docs/native/README.md` (the native runbook); PDPA mechanics live in
`docs/security/pdpa-dsr.md`. This document deliberately separates what the
CODEBASE already satisfies from what only an operator holding Apple Developer
Program and Google Play Console credentials can do.

**The artifact under review:** NOMOFEE — a multi-vendor marketplace where
shoppers buy physical goods from independent storefronts, with wallet /
vouchers / affiliate rewards on the money rails. Payments are executed by an
external PSP on its own page; no card/PAN data ever touches NOMOFEE servers.
The app is the single-route SPA (React 19 + Next.js 16 static export, G3)
wrapped by Capacitor v8. The native bundle ships the **shopper experience
only**: the PortalFab portal-switcher is hidden in the native variant and the
seller / admin portals (including MFA/TOTP) remain web-only. Auth inside the
shell is Bearer-token-in-localStorage (cookies are not reachable cross-origin
in the Capacitor WebView). All API traffic is HTTPS `fetch` to
`NEXT_PUBLIC_API_BASE_URL`; chat is socket.io over WSS to the same host. There
are NO third-party SDKs, NO ads, NO tracking SDKs and NO analytics SDKs in the
native bundle. Fonts (Plus Jakarta Sans, Geist Mono — OFL-licensed) are
embedded via `next/font` as bundled webfonts, never fetched at runtime.

## 1. Scope & status

| Item | Status | Where |
|---|---|---|
| In-bundle SPA (Apple 4.2 requirement) | DONE in code | `capacitor.config.ts` `webDir: "out"` (G3 static export) |
| Account deletion in-app (Apple 5.1.1(v)) | DONE in code | G4.7 — `docs/security/pdpa-dsr.md` |
| Data export in-app (PDPA §30-style) | DONE in code | `GET /api/me/export` |
| DSR compliance log for admins | DONE in code | `DataSubjectRequest` table, SYS-07 view |
| CORS origin contract for the WebView | DONE in code, operator adds 2 env entries on launch day | `capacitor.config.ts` header comment; `docs/native/README.md` |
| Splash + status bar + safe areas | DONE in code | G5.4; `capacitor.config.ts` `plugins.SplashScreen` |
| Hardware-back handler | DONE in code | G5.3 (generalized `shopper-shell.tsx` dialog pattern) |
| Native icon generation | DONE in code (scripted) | `scripts/generate-native-icons.ts` (operator runs once + verifies) |
| appId / appName values | PLACEHOLDER + final | `capacitor.config.ts` — see §2 |
| Apple Privacy "nutrition labels" | OPERATOR questionnaire — mapping table in §3 |
| iOS privacy manifest file (`PrivacyInfo.xcprivacy`) | OPERATOR / submission-time — see §7 |
| Play Console app + package name | OPERATOR — see §4 |
| Play Data safety / Ads / Content rating / Target audience / Financial features | OPERATOR questionnaires — mapping table in §4 |
| Android signing keystore + Play App Signing | OPERATOR — see §4 |
| TestFlight groups / Play tracks | OPERATOR — see §3, §4 |
| Store listing (screenshots, copy, privacy-policy URL, support URL) | OPERATOR — nothing in the repo generates these |
| Pre-submission QA pass | OPERATOR — checklist in §6 |

Everything marked OPERATOR is a console / Xcode / Android Studio action. No
code changes are required for it; nothing in this document asks for a build or
a commit.

## 2. Submission identity decisions

- **appId — decide BEFORE `cap add` / first upload.** `capacitor.config.ts`
  ships `appId: "io.nomofee.app"` explicitly marked as a PLACEHOLDER mirroring
  the repo's nomofee.io domain. It is baked into the Android package name and
  the iOS bundle identifier at `cap add` time; renaming later is a manual
  migration. On Google Play the package name is **immutable after the first
  upload**; on App Store Connect the bundle ID is locked once the first build
  is uploaded. If the operator's real brand domain differs, change
  `capacitor.config.ts` first, then re-add the native platforms — never
  hand-edit afterwards.
- **App name.** `appName: "NOMOFEE"` in `capacitor.config.ts` is the name
  embedded in the builds. The store DISPLAY names ("NOMOFEE — Marketplace",
  etc.) are set in the consoles and can differ; check both stores for name
  collisions before writing listing copy.
- **Category.** Apple: primary **Shopping** (e-commerce; no secondary needed,
  but "Lifestyle" is the usual secondary if forced). Google Play: app
  category **Shopping**.
- **Age rating.** Apple questionnaire: content is user-generated (product
  reviews, seller chat with image attachments) — answer the UGC questions
  honestly and expect **12+** (uncontrollable user-generated content), not 4+.
  Google Play: fill the IARC content-rating questionnaire; with UGC and
  e-commerce it typically lands "Everyone" or "Teen", but the important answer
  is **Target audience: 18+** (recommended — commerce plus wallet / affiliate
  financial features; this also avoids the child-directed Families policies
  entirely).
- **Price.** Free on both stores (the app is a storefront; revenue is
  merchant-side). No in-app purchases to declare at submission — see §3 on
  rule 3.1.1 for why that must be re-confirmed.

## 3. Apple path (App Store)

### 3.1 Guideline 4.2 — minimum functionality: SATISFIED BY THE BUILD

4.2 rejects "repackaged websites" that merely point a WebView at a remote URL.
NOMOFEE's shell packages the full SPA **in-bundle**: the G3 static export is
the Capacitor `webDir` (`out/`, copied into the native project by
`bunx cap sync`), and `capacitor.config.ts` pins `androidScheme: "https"`
with `allowMixedContent: false` — the WebView serves the app from the local
origin (`capacitor://localhost` on iOS, `https://localhost` on Android) and
only API / chat traffic leaves the device, over HTTPS/WSS to the operator's
own domain. **Operator rule that keeps this true: never point the shell at a
remote URL and never widen `allowMixedContent`.** The offline-verifiable QA
row in §6 (airplane-mode cold start) is the evidence to capture in case a
reviewer asks.

### 3.2 Guideline 3.1.1 — IAP: physical goods via external PSP (exempt) — CONFIRM AT SUBMISSION

Current storefront inventory is **physical goods only** (marketplace products
plus shipping). Physical goods paid through an external payment service
provider that runs on its own page are exempt from Apple In-App Purchase.
NOMOFEE never stores card/PAN data — the PSP owns the payment page and the
card data; the app servers only ever see order financials and webhook events.

The exemption is conditional on inventory staying physical:

- If a **digital good, downloadable, voucher purchase, stored-value top-up or
  subscription** is ever sold inside the app, Apple IAP becomes mandatory for
  that flow and the external-PSP flow becomes a rejection.
- The platform DOES have wallet vouchers and stored value as ledger
  instruments — the operator must confirm at submission that no storefront
  flow SELLS wallet credit / vouchers / memberships in-app (today's checkout
  sells products + shipping only).
- Mark this as a per-submission confirmation, not a permanent fact: every
  future feature review of anything money-shaped should re-check 3.1.1.

### 3.3 Guideline 5.1.1(v) — account deletion in-app: SATISFIED (G4.7)

Apps with account creation must offer in-app account deletion. NOMOFEE's flow
is already built and shipped inside the shopper app (full mechanics:
`docs/security/pdpa-dsr.md`):

1. In-app **Settings → "Your data (PDPA)" → danger zone**.
2. Password re-auth (async scrypt verification — same as login) plus a typed
   `DELETE` confirmation string.
3. `POST /api/me/delete-account`.
4. Business guards return **409 with actionable messages** for
   `ACTIVE_ORDERS`, `WALLET_NONZERO`, `PENDING_PAYOUT` — the UI explains what
   to resolve first (finish/settle orders, zero the wallet, settle affiliate
   payouts), which is acceptable review UX rather than a dead end.
5. Dual strategy decided per request: hard delete when no affiliate profile
   exists, otherwise an anonymized shell; financial ledger rows are never
   deleted (PDPA §32(3)-style retention). Every attempt is logged to the
   `DataSubjectRequest` table (admin SYS-07 view).

No web-only escape hatch is needed — the deletion UI is reachable inside the
native app, which is exactly what 5.1.1(v) requires.

### 3.4 App Privacy "nutrition labels" — mapping table

Posture: **no tracking, no third-party sharing**. "Data used to track you
across apps / websites: None." "Data shared with third parties: None" — the
PSP receives payment data on its own page outside the app's data flows, and
there are no analytics/ads SDKs. The table below maps the platform's real data
inventory to Apple's taxonomy; fill the App Store Connect questionnaire from
it verbatim.

| Apple label | NOMOFEE data | Linked to identity | Used for tracking | Purpose |
|---|---|---|---|---|
| Contact Info | email address; display name; phone (optional); shipping address | Yes | No | App Functionality (account, order fulfilment) |
| Identifiers | random per-device localStorage token (guest-cart + shopper device tokens); utm attribution ids | Yes | **No** (first-party attribution only, never sold/shared) | App Functionality, Analytics (first-party) |
| Purchases | order history + items | Yes | No | App Functionality |
| Financial Info | wallet balance, vouchers, affiliate rewards (ledger entries; never card/PAN) | Yes | No | App Functionality |
| User Content | product reviews; seller chat messages + image attachments (delivery proofs); store follows | Yes | No | App Functionality |
| Health, Location, Contacts, Browsing History, Search History, Diagnostics | **none** — the CSP explicitly disables `camera=()`, `microphone=()`, `geolocation=()`; no advertising IDs, no location, no contacts, no crash SDKs | — | — | — |

Notes for the questionnaire: "collection" here means transmitted off-device
to the operator's own API; notifications and the server-side activity log
(first-party, capped in export per `docs/security/pdpa-dsr.md`) fall under the
Identifiers / App Functionality answers above and involve no third party.
Account data is required for account features; phone and avatar are optional
fields.

### 3.5 TestFlight ladder

1. Upload from Xcode (Product → Archive → Distribute App → App Store Connect
   upload) with the release bundle ID / signing from §2.
2. **Internal testing** group (up to 100 internal testers, App Store Connect
   users): no external beta review — builds are installable within minutes.
   Use this for the §6 QA pass on real devices.
3. **External testing** (TestFlight public link / up to 10,000 testers):
   requires Apple beta app review — same questionnaire posture as §3.4.
   Recommended once internal QA is green and listing metadata exists.
4. App Review submission: expect scrutiny on §3.1/§3.2/§3.3 above; attach the
   airplane-mode screenshot and a demo shopper account (with a refundable
   payment path note) to the review notes.

## 4. Google Play path (Play Console)

### 4.1 App creation and identity

- Create the app in Play Console; **set package name `io.nomofee.app` (or the
  final decision from §2) on the FIRST upload** — renaming after publish is
  impossible, full stop.
- Fill: default language, app name, category (Shopping), contact email.
- The "App content" section must be completed before any track beyond
  internal: Data safety form (§4.2), Ads declaration (**contains no ads** —
  honest: the bundle has zero ad SDKs), Target audience (18+, §2), Content
  rating questionnaire (IARC), News app (no), Government app (no), **Financial
  features** — declare marketplace / affiliate payout features: answer yes
  where the form asks about user-to-user payments, earning money or payouts
  (the affiliate programme pays real commissions). Expect this to trigger
  **additional review** on first submission; budget the calendar time.

### 4.2 Data safety form — mapping table

Same inventory as §3.4, expressed in Play's taxonomy. Play asks
collected / shared / optional, plus security practices.

| Play data type | Collected | Shared | Optional? | Notes |
|---|---|---|---|---|
| Personal info — name, email, address, phone | Yes | No | phone optional; email/name/address required for accounts + fulfilment | shopper account + shipping |
| Financial info — purchase history; stored value (wallet, vouchers, affiliate rewards) | Yes | No | no | no card data; external PSP only |
| Photos and videos | Yes | No | yes | chat image attachments (delivery proofs) uploaded by the user |
| Device or other IDs | Yes | No | yes | random localStorage device token; NOT an advertising ID; first-party attribution only |
| App activity — page views / attribution events, activity log | Yes | No | yes | first-party server-side analytics; notifications are transactional |

Security-practices answers: data encrypted in transit — **yes** (HTTPS API,
WSS chat, `allowMixedContent: false`); users can request data deletion —
**yes**, in-app (§3.3 flow + `docs/security/pdpa-dsr.md`); data deletion URL —
point at the in-app flow described in the privacy policy; no data shared with
third parties; no ads; no analytics SDKs.

### 4.3 Signing (.aab)

1. Build the release **Android App Bundle** (`.aab`), not APK, for any track
   beyond internal sideloading.
2. Generate the **upload keystore** in Android Studio (Build → Generate Signed
   Bundle → create keystore). Keep it OFF the repo: `.gitignore` already
   guards the generated `android/app/build` outputs, but a committed keystore
   is an unrecoverable secret leak — keystore files must live outside the repo
   in an operator-controlled location (password manager + encrypted backup).
3. Wire it via a `keystore.properties` file in `android/app` (storeFile /
   storePassword / keyAlias / keyPassword) referenced by the Gradle release
   config; keep that file untracked too (it contains only paths + passwords —
   the actual `.jks`/`.keystore` file stays external).
4. **Enable Play App Signing** (default for new apps): Google holds the
   signing key, the upload key can be reset if lost — but only if the
   enrollment recovery credentials / upload-key reset request are actionable.
   Store the Play App Signing recovery credentials with the same care as the
   keystore. Losing both = permanent inability to update the listing.

### 4.4 Release ladder

1. **Internal testing track** — fastest iteration (minutes, no review); use
   for the §6 QA pass on real Android devices.
2. **Closed testing track** — invite a group; required for NEW personal
   developer accounts before production access (current policy demands a
   closed test with a minimum tester count and duration — verify the exact
   numbers in Play Console when creating the account; this is the single
   biggest schedule risk for a brand-new account).
3. **Production — staged rollout**: start at a low percentage (e.g. 1–5%),
   watch crash rate / checkout funnel / chat connect errors, then step
   10% → 50% → 100%. Halt is available at every step; a halted rollout does
   not un-serve already-updated devices, so step small on day one.

## 5. PDPA (Malaysia) mapping

- The operator's regulatory frame is **Malaysia PDPA 2010** (not GDPR). The
  operator chose to build DSR tooling anyway; it is live and shopper-facing:
  `GET /api/me/export` (data portability) and `POST /api/me/delete-account`
  (guarded erasure) — full behavior, caps and audit trail in
  `docs/security/pdpa-dsr.md`.
- Both endpoints are ordinary authenticated HTTP and work identically inside
  the native shell (Bearer token from localStorage; CORS origins
  `capacitor://localhost` + `https://localhost` are on the server allowlist —
  the operator adds both entries to `CORS_ALLOWED_ORIGINS` (API tier) and
  `CHAT_CORS_ALLOWED_ORIGINS` (chat hub) at native-launch day, per the origin
  contract in the `capacitor.config.ts` header).
- Store compliance hooks satisfied by the same machinery: Apple 5.1.1(v)
  (§3.3) and Play's "users can request data deletion" security-practice answer
  (§4.2) both point at the in-app flow; the export doubles as the evidence
  pack for a §30-style access request.
- **Residual (honest):** v1 DSR covers **shopper accounts only**. Seller and
  admin erasure is a support workflow (operator-assisted, store handover /
  termination first — see the Scope section of `docs/security/pdpa-dsr.md`).
  This is consistent with the native app being shopper-only, but the
  **privacy policy URL submitted to both stores must say so** — describe the
  seller DSR path as a contact-support process.

## 6. Pre-submission QA checklist (G5 acceptance, run on BOTH platforms)

The G5 acceptance from the roadmap: debug build on Android emulator + iOS
simulator — login → browse PDP → add to cart → checkout → chat, **all against
the remote API** (no fixtures, no localhost stubs). Repeat the same ladder on
at least one physical device per platform before store submission.

Environment (once):

- [ ] `NEXT_PUBLIC_API_BASE_URL` and the chat WSS endpoint in the native build
      point at the production domain.
- [ ] Server CORS allowlists (API + chat hub) contain
      `capacitor://localhost` and `https://localhost`.
- [ ] Icons generated: `bun scripts/generate-native-icons.ts` run once;
      Android mipmaps + the single 1024px iOS AppIcon visually verified
      (rounding masks, no clipped logo, dark splash `#0b2229` contrast).
- [ ] Splash artwork distributed: `bun scripts/generate-native-splash.ts` run
      after `native-assets/splash-master.png` exists — brand-dark artwork with
      the NOMOFEE wordmark + subtle Malaysian-flag watermark on every cold start.

The acceptance ladder:

- [ ] Fresh install, cold start: splash shows brand dark `#0b2229`, auto-hides
      within the 2 s safety bound, app shell interactive.
- [ ] Login as a shopper; token persists across an app kill + relaunch
      (localStorage bearer token).
- [ ] Browse storefront → product detail page (PDP) renders, images load from
      the remote media host.
- [ ] Add to cart → cart reflects the item (guest device token works before
      login too — verify both orders: guest-add-then-login, and login-then-add).
- [ ] Checkout → external PSP page loads, payment completes, return to app,
      order appears in order history with correct financials.
- [ ] Chat with a seller: WSS connects from the WebView origin, messages flow
      both ways, an image attachment uploads and renders.
- [ ] **Airplane-mode cold start**: the in-bundle SPA still boots (shell, nav,
      cached fonts — the 4.2 evidence), API calls fail gracefully with visible
      error states, no white screen, app recovers when connectivity returns.
- [ ] Hardware back (Android) / back navigation: in-app history pops page by
      page; open dialogs (checkout/auth confirmations) close on back instead
      of exiting; back on the top route asks/ exits per the G5.3 handler — no
      accidental instant-exit mid-checkout.
- [ ] PortalFab portal-switcher hidden; deep-link/manual entry of seller /
      admin routes goes nowhere in the native variant.
- [ ] No camera / microphone / geolocation permission prompt ever appears
      (CSP `camera=()`, `microphone=()`, `geolocation=()`).
- [ ] Throwaway account: exercise Settings → "Your data (PDPA)" → export
      (file lands in the device's files/downloads area, opens as JSON) and
      delete-account (confirm the 409 guard copy when data is left unresolved,
      then complete the deletion on a clean account).
- [ ] Both stores' staged rollout monitoring hooks known: where crash rate and
      the checkout funnel are watched on release day.

## 7. Honest residuals (rejection risks and operator-owned gaps)

1. **Privacy manifest FILES are submission-time artifacts, not repo code.**
   The repo contains the data inventory and endpoints, but the iOS
   `PrivacyInfo.xcprivacy` manifest (if App Review requires one for
   required-reason API usage in the Capacitor/WebKit layer at submission
   time) and the Play Data safety form are console/Xcode actions owned by the
   operator. Treat both as derived from §3.4 / §4.2 and re-check the labels
   every submission.
2. **appId is a placeholder** (`io.nomofee.app` in `capacitor.config.ts`) —
   must be finalized before `cap add` / first upload (§2). Package rename
   after publish is impossible on Play.
3. **3.1.1 borderline (Apple):** the exemption holds only while the catalog
   stays physical goods + shipping. Any future in-app sale of digital goods,
   vouchers, wallet top-ups or subscriptions mandates IAP (§3.2). Re-confirm
   at every submission.
4. **4.2 wrapper perception (Apple):** mitigated by the in-bundle export,
   offline boot evidence (§6) and native navigation behavior, but a reviewer
   can still flag a marketplace SPA as "repackaged website"; the rebuttal is
   the airplane-mode screenshot plus the working native back/splash/status
   behavior. Low probability, non-zero.
5. **Play financial-features review:** the marketplace + affiliate payout
   declarations (§4.1) commonly trigger extra review round(s) and follow-up
   questions on first submission; new personal accounts additionally face the
   closed-testing gate before production (§4.4). Schedule accordingly.
6. **Seller/admin DSR is a support workflow** (v1 shopper-only —
   `docs/security/pdpa-dsr.md` §Scope). The store privacy policy must state
   it; a reviewer or a buyer complaint could otherwise read it as a gap.
7. **Keystore / Play App Signing recovery credentials** are single points of
   failure (§4.3). No repo tooling backs these up; operator custody only.
8. **Store listing assets** (screenshots at required device sizes, promo
   copy, privacy-policy URL, support URL) are entirely operator-authored;
   nothing in the repo produces them, and both stores block submission until
   they exist.
