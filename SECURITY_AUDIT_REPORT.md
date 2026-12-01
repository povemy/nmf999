# SECURITY AUDIT REPORT — NOMOFEE Platform
**Mode:** Report only — NOTHING was fixed (per operator instruction)
**Date:** 2026-11-13
**Scope:** Entire platform at `/home/z/my-project` (Next.js 16 + Prisma/Postgres (Supabase) + Bun + Capacitor static native shell + 2 mini-services), checked against the operator-supplied attack list (`upload/comprehensive list of web application vulnerabilities, security bypasses, and technical threats organized by category.txt`, ~950 entries) **including hidden/internal features** (cron, dev endpoints, import pipeline, affiliate internals, mini-services, seed accounts).
**Method:** 3 parallel deep code-recon passes (every one of the 295 API route files inventoried) + live exploitation probes from the server console (curl; benign, non-destructive).

---

## 1. EXECUTIVE SUMMARY

**Overall verdict:** The platform's *core engineering security* (money math, access control, injection resistance, session handling) is **unusually strong** for a webshop. However, the platform is currently running with **development-mode conveniences enabled on an internet-reachable preview**, and THAT is where the highest-likelihood real-world attacks concentrate. Several of these give **full admin takeover or payment forging today**, with zero skill required.

- 295 API route files inventoried (171 GET / 141 POST / 32 PATCH / 21 DELETE / 10 PUT)
- ~950-item attack list triaged: **72 applicable categories audited in depth, ~230 N/A by architecture, remainder covered as sub-cases**
- 6 findings **live-confirmed by active probing**, 20+ code-confirmed findings, 10 areas verified hardened

> The single most important takeaway: **every "critical" finding below is gated on `NODE_ENV=development` or a sandbox flag — the code has production fail-closed guards for all of them. The danger is the current deployment posture (dev flags on a public URL), not the architecture.**

---

## 2. TOP-LIKELIHOOD RANKING (operator's core question: "which attacks have the highest possibility to be used on this platform?")

Ranked by **likelihood × impact** as the platform stands right now (public preview URL, dev env):

| # | Attack (from the list) | Likelihood | Impact | Why |
|---|---|---|---|---|
| 1 | **Default Credentials / Administrative Interface Exposure** (`/api/auth/dev-accounts`) | **Certain — verified live** | **Full takeover (superadmin)** | Endpoint publicly returns plaintext credentials for 4 admins (incl. `admin@nomofee.io` / superadmin), 5 sellers, 2 shoppers. Anyone with the preview URL owns the platform. |
| 2 | **Bypassing Payment Gateways / Webhook Signature Evasion** (dev secret fallback `sm_webhook_secret_demo`) | **High — code-confirmed** | **Free orders (forge "paid")** | HMAC secret falls back to a public constant in dev; signed webhook marks any pending payment paid. Production fails closed (503), so this is dev-only. |
| 3 | **Missing Function Level Access Control — unauthenticated cron** (`/api/cron/*`) | **Certain — verified live** (`"auth":"dev-open"`) | Medium-High | All 8 cron jobs callable anonymously in this env (session purge, expiry sweep, refund reconcile, affiliate tick, webhook delivery…). Production fail-closed exists. |
| 4 | **Missing Function Level Access Control — `/api/shipping/tick`** | **Certain — verified live (HTTP 200)** | Medium | Unauthenticated, CSRF-exempt, DB-mutating: advances EVERY mock shipment; `delivered` transitions trigger order-completion side effects (affiliate commission release, payout-clock start). |
| 5 | **Information Disclosure** (`/codebase-summ.txt`) | **Certain — verified live** | Medium | 39 KB full business-logic/architecture summary publicly served — perfect recon for targeted attacks (and it advertises where money features are). |
| 6 | **Discount Code Brute-Forcing** (`/api/checkout/quote` oracle) | **High — verified live** | Medium | Unthrottled coupon oracle; live coupon confirmed (`WELCOME10` → valid, −RM19.90). Dictionary attack is free. |
| 7 | **Rate-Limit Bypass via X-Forwarded-For spoofing** | **Medium — verified on direct path** | Medium | 11/11 rotating-XFF login attempts unthrottled (10/min/IP defeated). Edge (Caddy) overwrites XFF, so remote attackers are limited; direct/reachable app path is not. **No account lockout exists at all** — credential stuffing remains viable within 20 guesses/h/email. |
| 8 | **Account Enumeration** (`register` 409 EMAIL_TAKEN) | **Certain — verified live** | Low-Medium | Shopper register leaks existence of ANY account (cross-checked vs seller + admin tables). |
| 9 | **Clickjacking** (no `X-Frame-Options` / no `frame-ancestors`) | **High — verified live** | Medium | App framable by any site, plus `SameSite=None` session cookies → UI-redressing of ambient-cookie flows. Documented as deliberate (preview embed) pending `CSP_FRAME_ANCESTORS`. |
| 10 | **Session theft via XSS → localStorage Bearer bridge** | Medium (needs an XSS sink) | **Critical** | Session token stored in `localStorage` + sent as `Authorization: Bearer`; CSP `script-src 'unsafe-inline'` means one XSS = full account theft. **No user-reachable XSS sink exists today** (verified), so likelihood is conditional. |
| 11 | **Transaction Replay / IDOR via guest idempotency binding** | Medium | Low-Medium | Guest checkout replay binds on `shopperId=null !== null → false` — anyone holding a victim's Idempotency-Key gets their orderNumbers/paymentRef/total. |
| 12 | **Coupon/Discount Abuse — `perCustomerLimit` never enforced** | **High** | Medium | "1× per customer" coupons are reusable by the same email on every order until the global cap. |
| 13 | **Supply Chain (malicious/phantom package)** — `lodash@4.18.1` | Low (unimported) | High if real | Version does not exist on public npm; no dist metadata in lock; currently **zero imports** in source. Needs provenance verification. |
| 14 | **Resource Exhaustion (DoS)** — no body limits, unthrottled public reads | Medium | Medium | No request-body size limit anywhere; heavy quote/pricing computation unthrottled for authenticated users; in-memory rate stores are per-process. |
| 15 | **Secret in VCS** — `.staging-mfa-key` committed | **Certain — verified in git** | Medium | Staging MFA encryption key tracked in git history (commit `6de7988`). |

---

## 3. LIVE-CONFIRMED FINDINGS (probed from the server console)

### F-01 [CRITICAL, dev-gated] Public credential dictionary endpoint
- **Attack names:** Default Credentials · Administrative Interface Exposure · Hidden Dev Endpoints
- **Probe:** `GET /api/auth/dev-accounts` → **HTTP 200** with plaintext credentials for 4 admins (incl. superadmin `admin@nomofee.io / Admin123!`), 5 sellers, 2 shoppers, 1 affiliate.
- **Code:** `src/app/api/auth/dev-accounts/route.ts:51-53` — dual gate `NODE_ENV==="development" && NOMOFEE_SHOW_DEV_LOGIN_CREDENTIALS==="true"`, fail-closed (404) otherwise; each listed account re-verified against the documented password.
- **Blast radius:** attacker logs in as superadmin → full admin command centre (PII exports, payouts, settings writes, seller termination).
- **Production verdict:** fail-closed. **Current env:** OPEN (`/api/health` confirms `nodeEnv: development`).

### F-02 [HIGH, dev-gated] Payment-webhook forgery with public dev secret
- **Attack names:** Bypassing Payment Gateways · Exploiting Webhooks · Signature Evasion
- **Code:** `src/app/api/webhooks/payments/process.ts:56-70` — `PSP_WEBHOOK_SECRET` unset + non-production → falls back to **`"sm_webhook_secret_demo"`** (documented, public). HMAC = HMAC(secret, `ref.eventType.amount.ts`), so a dev attacker can sign a valid `payment.paid` webhook for any pending payment ref and mark orders **PAID** without paying.
- **Mitigations that still apply:** amount must equal server-computed `totalMinor` (`process.ts:295-297`); claim-first serializable tx; production throws 503 when secret unset. The mock `simulate` rail is separately gated (404 in production unless Setting `psp.mock.enabled=true`).
- **Probe:** not executed (would mutate order/payment state); verified by code-read + secret confirmed present in source.

### F-03 [HIGH, dev-gated] All 8 cron jobs callable without any secret
- **Probe:** `POST /api/cron/session-purge` → **200** `{"data":{"throttled":true,"purged":0,"auth":"dev-open"}}`; `POST /api/cron/health-watch` → 200, executed.
- **Code:** `src/lib/cron-auth.ts:36-70` — dev-open outside production; production: fail-closed 503 without `CRON_SECRET`, timing-safe compare when set. All 8 routes call `assertCronAuth` (grep-verified, 22 call sites).
- **Impact in dev:** an anonymous visitor can drive refund-reconcile, webhook-delivery, expiry sweeps, analytics ticks at will (each internally throttled — abuse mostly becomes noise/DoS rather than state corruption).

### F-04 [HIGH] Unauthenticated, CSRF-exempt, DB-mutating shipping tick
- **Probe:** `POST /api/shipping/tick` → **HTTP 200** `{"advanced":0,...}` (no shipments in transit at probe time).
- **Code:** `src/app/api/shipping/tick/route.ts:13-25` — "Intentionally unauthenticated"; 1.5 s in-memory throttle only; **exempted from the CSRF gate** (`src/proxy.ts:140`).
- **Impact:** `tickShipments()` advances every mock shipment; DELIVERED transitions complete orders and (per seller-deliver parity logic in `lib/shipping.ts`) release affiliate commissions / start payout-hold clocks. An anonymous third party can force-advance the fulfillment lifecycle of orders it does not own.
- **Production verdict:** same — this endpoint has **no production gate at all**. It is the only unauthenticated DB-mutating route found.

### F-05 [MEDIUM] Full platform dossier served at `/codebase-summ.txt`
- **Probe:** `GET /codebase-summ.txt` → **HTTP 200, 39,243 bytes** — "CODEBASE & BUSINESS-LOGIC SUMMARY FOR EXTERNAL AI ANALYSIS": architecture, business model, feature status, opportunities.
- **Impact:** recon gift for any attacker (knows exactly where money features live); also to LLM scrapers.
- **Note:** repo even contains a leak-scan script (`scripts/readiness/phase3-work2-public-leak-scan.ts`) — this file evaded it.

### F-06 [MEDIUM] Unthrottled coupon oracle (brute-forceable codes)
- **Probe:** `POST /api/checkout/quote` `{"items":[{"variantId":"cmvizi5f3005nq7niby1uuyck","qty":1}],"couponCode":"WELCOME10"}` → `{"valid":true,"discountMinor":1990}`; invalid codes → distinct reason. **No rate limit** on the route (`src/app/api/checkout/quote/route.ts` — no `rateLimit` call; confirmed).
- **Code:** codes are seller-chosen 3–24 chars `[A-Z0-9_-]` (`src/app/api/store/coupons/route.ts:48-51`) — small dictionary space.
- **Attack names:** Discount Code Brute-Forcing · API Resource Exhaustion (Rate Limiting Bypass)

### F-07 [MEDIUM] XFF-spoofing defeats the IP rate-limit bucket on the direct app path
- **Probe:** 11 failed logins, each with a fresh `X-Forwarded-For` → **11×401, zero 429** (limit is 10/min/IP). Control without rotation engages the bucket.
- **Code:** `src/lib/rate-limit.ts:229-236`, `src/lib/ratelimit.ts:66-75` — first XFF value is trusted as client IP.
- **Edge reality:** Caddy `header_up X-Forwarded-For {remote_host}` (Caddyfile default handle) **overwrites** client-supplied XFF → through the public gateway the bypass is defeated. Attackers need direct reach to `:3000` (LAN/sandbox) or a misconfigured edge.
- **Compounding:** **no account lockout policy exists** (only throttles). Credential stuffing: 20 guesses/h/email per credential, unlimited emails.

### F-08 [MEDIUM] Account enumeration oracles
- **Probe:** `POST /api/auth/shopper/register` with an existing SELLER email → **409 EMAIL_TAKEN**; fresh email → 200 (test account created, see §7).
- **Code:** `src/app/api/auth/shopper/register/route.ts:45-47` cross-checks seller+admin tables. Login/forgot are uniformly worded + timing-equalized (good) — the register oracle is the accepted tradeoff.
- **Attack names:** Account Enumeration (Login/Registration)

### F-09 [MEDIUM] Clickjacking open by default + SameSite=None cookies
- **Probe:** response headers on `/`: **no `X-Frame-Options`, no `frame-ancestors` in CSP**; cookies set `SameSite=None; Secure` by design.
- **Code:** `next.config.ts:113-120` + `src/lib/config/csp.ts` — deliberate until `CSP_FRAME_ANCESTORS` is set; CSRF proxy gate (`src/proxy.ts:349-429`) compensates with Fetch-Metadata/Origin/JSON-content-type ladder, and Bearer-authenticated calls bypass the gate by design.
- **Attack names:** Clickjacking (UI Redressing) · Nested Clickjacking · CSP Bypass via Clickjacking · CSRF (partially mitigated — see F-19)

### F-10 [MEDIUM] Public `/api/health` discloses deployment internals
- **Probe:** returns `nodeEnv: "development"`, DB fingerprint, business counts (49 stores / 34 products / 1,212 orders), ledger invariant internals, checkout semaphore config.
- **Code:** `src/app/api/health/route.ts:23-57` — documented decision ("magnitudes only, no IDs"); still a banner-grabbing/intel surface that tells attackers exactly which mode the platform is in (which is precisely what makes F-01..F-04 attractive).

---

## 4. CODE-CONFIRMED FINDINGS (not live-fired, or impact-limited)

| ID | Severity | Finding | Attack-list mapping | Evidence |
|---|---|---|---|---|
| F-11 | Med | **Guest idempotency replay binding hole** — `existingGroup.shopperId !== (me?.id ?? null)`; two anonymous callers both `null` → replay allowed cross-guest; leaks orderNumbers/paymentRef/totalMinor to whoever presents the Idempotency-Key (client-minted UUID) | Transaction Replay · IDOR in API · Insecure Direct Object Reference | `src/app/api/checkout/create/route.ts:133-149` |
| F-12 | Med | **`perCustomerLimit` never enforced** — admin/seller UI sets it, `couponVerdict()` checks only isActive/scope/dates/minSpend/maxRedemptions; same email reuses a "1× per customer" coupon every order | Coupon/Discount Code Abuse (Infinite reuse) | `src/app/api/checkout/pricing.ts:146-179`; no per-customer `CouponRedemption` counting exists (grep-verified) |
| F-13 | Med | **Session token in localStorage + Bearer bridge + `script-src 'unsafe-inline'`** — one XSS = full session theft (httpOnly cookie is not the only transport); CSP has no nonces/hashes (required by Next bootstrap + inline watchdog) | Insecure Local Storage Usage · XSS via React dangerouslySetInnerHTML · CSP bypass | `src/lib/session-client.ts:30,214-217`; `src/lib/config/csp.ts:76-91` |
| F-14 | Med-Low | **Seller self-purchase review farming** — self-review block compares emails only; second shopper account + self-purchase passes verified-purchase gate and farms the review reward | Logic Flaw in Reputation System · Referral Abuse | `src/app/api/sf/[slug]/products/[pSlug]/reviews/route.ts:171-174,236-241` |
| F-15 | Med-Low | **Seller marks own order delivered** → immediately approves pending affiliate commissions and starts payout-hold clock (seller-controlled money clock; mitigated by hold days + admin refunds) | Workflow Bypass · Business Logic | `src/app/api/store/orders/[id]/deliver/route.ts:30-39` |
| F-16 | Low-Med | **No request-body size limit anywhere** (proxy or next.config); account-path checkout has no IP throttle; no per-line qty cap at checkout (stock guard is the only bound); unthrottled public GETs + in-memory per-process rate stores | Resource Exhaustion via Large Payloads · Missing Resource Limits · API Resource Exhaustion | proxy/next.config (absence); `create/route.ts:171` |
| F-17 | Low | **Webhook URL registration lacks private-IP check** (`/^https?:\/\//` only) — outbound delivery IS SSRF-hardened (`safeRequestJson` → scheme/IP/metadata/redirect/DNS-pinning guards), so exploitation requires first bypassing safe-fetch | Exploiting Webhooks (SSRF) · SSRF on Internal Endpoints | `src/app/api/store/webhooks/route.ts:57-60`; `src/lib/safe-fetch.ts` |
| F-18 | Low | **Import-job token compared non-timing-safe; tokens in URLs** (end up in logs) | Information Leakage · Timing Attacks | `src/app/api/import/jobs/[id]/route.ts:25` |
| F-19 | Low | **CSRF gate edges** — requests with no Origin AND no Sec-Fetch-Site pass; `Authorization: Bearer`/marker bypass whole gate; `SameSite=None` widens exposure; gate correctly protects ambient-cookie flows only | CSRF via JSON · CSRF on POST | `src/proxy.ts:360-372,425-428` |
| F-20 | Low | **POD proof accepts any `data:image/*`** incl. `image/svg+xml` (rendered via `<img>` — script-inert in modern browsers; allowlist would be tighter) | XSS via SVG Files | `src/lib/shipping.ts:762-770` |
| F-21 | Low | **Inconsistent WhatsApp sanitize** — server stores raw `whatsapp` string; `pdp/sections.tsx` builds `https://wa.me/${raw}` without the digit-strip storefront.tsx applies | Host Header/HTML Injection (LOW) | `src/components/shopper/pdp/sections.tsx:333-335` vs `storefront.tsx:1065-1074` |
| F-22 | Low | **`android:allowBackup="true"`** — localStorage session tokens land in device backups | Insecure Data Storage on Mobile | `android/app/src/main/AndroidManifest.xml` |
| F-23 | Medium | **`.staging-mfa-key` committed to git** (65-byte key material; history retains it) | Hardcoded Encryption Keys · Secret in VCS | `git ls-files` → `.staging-mfa-key`, commit `6de7988` |
| F-24 | Medium | **`lodash@4.18.1` phantom package** — version does not exist on public npm (upstream final 4.17.21); lock entry has empty registry URL; **zero imports in src/scripts/mini-services** → exploitability low until it is imported, but provenance must be verified | Supply Chain Attacks (Typosquatting) · Malicious npm Packages | `node_modules/lodash/package.json`; `bun.lock:1090`; grep: no imports |
| F-25 | Low | **`X-Powered-By: Next.js`** exposed (fingerprinting) | Server Banner Grabbing | live headers; `poweredByHeader` unset in next.config |
| F-26 | Low | **Guest cart token: non-httpOnly cookie + `Math.random` fallback mint** (when `crypto.randomUUID` unavailable) — capability model is fine; contents are mild PII | Insecure Cookie Attributes · Cookie Forgery | `src/lib/cart.ts:25-45`; `src/lib/session-client.ts:101-108` |
| F-27 | Low | **Admin settings PUT accepts arbitrary Setting keys** (superadmin) incl. `psp.mock.enabled` → single-role compromise = re-enable payment-simulate money rail in production | Mass Assignment (Overposting, admin-scoped) | `src/app/api/admin/settings/route.ts:68-73`; `src/lib/psp.ts:206-213` |
| F-28 | Info | **Payment capability URLs unthrottled** — `GET /api/checkout/payments/ref_*` (status+amount+orderNumbers) / `retry`; 64-bit random ref space (2^64 — enumeration infeasible) | IDOR in API · Forced Browsing | `src/app/api/checkout/create/route.ts:360` |
| F-29 | Info | **Dead/misleading security surfaces** — Prisma `ApiKey` model exists but zero code paths use it; seller "API keys" UI mints `Math.random()` tokens that nothing validates; `impersonate` capability defined but unimplemented | Improper Asset Management (Hidden Endpoints) · Hallucinated Security Checks | `prisma/schema.prisma:1399-1410`; `src/components/seller/integrations.tsx:390-467`; `src/lib/admin-caps.ts:24` |
| F-30 | Info | **Chat-hub CORS reflects any origin when env unset** (`origin:true` + `credentials:true` sandbox default) — connections still require a validated token, joins re-authorized server-side per room; exploitability low | Insecure WebSockets (CSWSH) · PostMessage/Origin Bypass | `mini-services/chat-service/index.ts:112-134` |

---

## 5. VERIFIED-HARDENED AREAS (attacked on the list, held up in review/probe)

1. **SQL Injection (all 7 variants incl. blind/OOB):** every DB call goes through Prisma with parameterized inputs; the only raw SQL is tagged-template parameterized (`lib/affiliate.ts:675,714`, refund/payout/health routes) or internally-generated identifiers (`$executeRawUnsafe("SAVEPOINT fin1_sp_…")` charset-restricted, `lib/ledger.ts:158-161`). No `$queryRawUnsafe` with interpolation. **CLEAN.**
2. **NoSQL/LDAP/XPath/XQuery/ORM injection:** no MongoDB/LDAP/XPath stack; Prisma covers ORM. **N/A.**
3. **OS Command Injection / Code Injection / eval:** no `exec`/`eval`/`Function`/string-`setTimeout` on user input anywhere in src. **CLEAN.**
4. **SSTI/LFI/RFI/SSI/XSLT/XXE/XML:** no server-side template engines with user input, no file-inclusion primitives, no XML parsing. **N/A.**
5. **XSS (stored/reflected/DOM):** only 2 `dangerouslySetInnerHTML` sinks, both static constants (watchdog script, chart CSS); no innerHTML/document.write/markdown renderers; all user text renders as React text; user URLs pass `lib/url-guard.ts` (http(s)-only, no `javascript:`/`data:`/userinfo/`//` smuggling); reviews have dedicated sanitization + XSS-content rejection; placeholder SVG strips `<>&`. **No user-reachable sink found.**
6. **Access control / IDOR / BOLA / BFLA:** all PKs are `cuid()` (non-guessable); sequential business keys (`NM-…`, `PO-…`) are behind ownership checks everywhere; seller mutations derive identity from session → `storeId`, never client-supplied; admin routes all behind `requireAdmin` + capability matrix (`admin-caps.ts`), unknown caps fail CLOSED to superadmin-only; bulk PII export gated to `reports.export`. **CLEAN except F-11/F-28.**
7. **Mass assignment / overposting:** no `request.json()` spread into Prisma; the two dynamic spreads pass whitelists (`validateVariants`, `validateAddressInput`). **CLEAN.**
8. **Authentication & session management:** scrypt N=16384 (strong), 16-byte salt, DUMMY-hash timing equalization; tokens 256-bit CSPRNG, sha256-at-rest; httpOnly+Secure cookies; 7-day TTL enforced server-side; logout truly deletes server rows; password change/reset rotates & revokes all sessions; admin TOTP MFA with AES-GCM-encrypted secrets, progressive lockout, recovery codes; OAuth marketplace tokens encrypted at rest. **STRONG.**
9. **Money math & payment integrity:** every price/discount/shipping/commission server-computed from DB in Int minor units; webhook amount equality check; claim-first serializable success tx; expired-group late payment creates reconciliation obligation instead of resurrection; conditional stock decrement kills oversell; vouchers atomic CAS. **STRONG — price/quantity/workflow manipulation not viable.**
10. **File upload:** single endpoint (admin campaign-media): magic-byte sniff, 3 MB cap, UUID filenames, path-segment validation everywhere; sellers cannot upload files at all (URL strings only, URL-guard sanitized). **CLEAN.**
11. **Webhook inbound integrity (production):** HMAC-SHA256 with ±10-min replay windows, timing-safe compares, log-then-verify, per-provider secrets fail-closed 503 in production; email (Svix) + shipping webhooks likewise. **CLEAN in production** (dev fallback = F-02).
12. **Cron infrastructure (production):** shared-secret, timing-safe, fail-closed. **CLEAN in production** (dev-open = F-03).
13. **Metrics/debug surface:** `/api/metrics` token-gated constant-time, fail-closed (probe: 503); no debug/test/seed HTTP routes exist; scheduler status endpoint loopback-bound.
14. **Mini-services:** chat hub authenticates every socket via server-side `hub-auth` (rate-limited per credential-hash), rooms re-authorized per join (cannot join another user's room), only the secret-gated loopback relay can broadcast, 1 MB frame cap; scheduler not publicly routed (Caddy restricts `XTransformPort` to 3003 only). **GOOD.**
15. **Native shell:** static export served from WebView origin (no remote `server.url`), `https` scheme, no cleartext, no deep links, no allowNavigation, FileProvider non-exported, no ATS exceptions; native variant skips zero auth checks (verified 6 call sites). **GOOD** (except F-22).
16. **Secrets management (server):** all runtime secrets (CRON_SECRET, PSP_WEBHOOK_SECRET, MFA_ENCRYPTION_KEY, IMPORT_TOKEN_ENC_KEY, ORDER_ACCESS_SECRET, EMAIL_OTP_SECRET) are **boot-fatal / fail-closed in production**; `.env` not git-tracked; `NEXT_PUBLIC_*` carries only endpoint/variant config (no secrets inlined).
17. **CORS:** exact-match allowlist + credentials, dev-only `Origin: null` reflection (must never reach prod — flagged); no wildcard anywhere.
18. **Tabnabbing:** every `target="_blank"` carries `rel="noopener|noreferrer"`. **CLEAN.**
19. **Prototype pollution / deserialization:** no unsafe deserialization anywhere; no client merge of untrusted keys into objects (zod-validated bodies). **CLEAN.**
20. **PWA/service worker:** dev profile caches nothing; native skips SW; no auth responses cached. **CLEAN.**

---

## 6. FULL CATEGORY COVERAGE vs THE OPERATOR'S LIST

| Category (list) | Verdict |
|---|---|
| Injection (SQL/NoSQL/ORM/LDAP/XPath/XQuery/Command/Code/Eval/SSTI/EL/OGNL/SOAP/GraphQL) | CLEAN or N/A (see §5.1–5.4) |
| SSRF (+blind/Gopher/Dict/metadata/DNS-rebinding) | Mitigated — inbound n/a; outbound only via SSRF-hardened `safe-fetch`; residual F-17 |
| Header/CRLF/Host-header injection | CLEAN (Next + Caddy normalize; no raw header reflection found) |
| SMTP/IMAP injection | N/A (transactional email via provider API, Svix-signed) |
| XSS (all 40+ variants incl. mXSS, JSONP, SVG, markdown, angular/vue client-template) | No user-reachable sink (see §5.5); posture risk only via F-13 |
| CSP/Clickjacking bypass family | Findings F-09 (framable by default, deliberate) |
| IDOR/BOLA/BOPLA/BFLA/forced browsing | CLEAN except F-11 (guest replay), F-28 (capability URLs — acceptable) |
| Privilege escalation (vertical/horizontal) | CLEAN (capability matrix fails closed; no role-default-to-admin patterns; no impersonation implemented) |
| Path traversal / Zip Slip / LFI | CLEAN (storage-seam segment validation; no archive extraction of user files) |
| CORS misconfig family | CLEAN in app (exact allowlist); chat-hub sandbox default reflects origins (F-30, low) |
| Exposed assets (.git/.env/backups/db/docker/logs) | CLEAN except F-05 (public dossier) — `.env` untracked; no dumps/db in `public/` |
| Auth attacks (stuffing/brute force/dictionary) | Partially mitigated: throttles + uniform errors; **no lockout** (F-07 compounding) |
| Session attacks (fixation/prediction/hijacking/expiration/logout) | CLEAN (256-bit tokens, sha256-at-rest, server-side TTL + purge, real logout/rotation) |
| Cookie attacks (tossing/forgery/attributes) | Attribute gaps only via F-09 design; `sm_cart` non-httpOnly (F-26, capability-scoped) |
| JWT attacks | N/A (no JWTs — opaque hashed session tokens) |
| OAuth/SAML/SSO | Only marketplace OAuth callbacks; tokens encrypted at rest; state validation flagged for future live test |
| Password-reset logic | CLEAN (uniform responses, burn-delay, grant bound to password epoch, replay dies, all sessions revoked) |
| MFA attacks | Admin MFA solid; shoppers/sellers have no MFA (by design — noted gap, not exploit) |
| Default credentials | **F-01 — live** (dev-gated) |
| Business logic (price/quantity/coupon/workflow/race/replay) | Price/qty/workflow: STRONG. Coupon: F-06, F-12. Replay: F-11. Races: ledger uses serializable tx + CAS (clean); dormant coin check-in has a TOCTOU scaffold (gated off) |
| Affiliate/referral abuse | Hardened (server-side attribution, self-referral rejected, commission posted once per item, clicks grant nothing) |
| Review/reputation abuse | F-14 |
| CSRF (all variants incl. WS) | Layered proxy gate; edges F-09/F-19; WS needs token (no CSWSH) |
| Clickjacking family | F-09 |
| Client-side (localStorage/sessionStorage/postMessage/DOM clobbering/prototype pollution) | Storage inventory fully mapped — tokens only; all JSON.parse guarded; no storage value grants privilege or price (server re-verifies); no postMessage listeners; **CLEAN except F-13 transport tradeoff** |
| WebSocket attacks | Handshake auth + per-join authorization (clean); CORS reflect (F-30) |
| Deserialization family | N/A / CLEAN |
| Supply chain (packages/CDN/SRI) | F-24 (lodash phantom), F-23 (key in VCS); no CDN/SRI usage (self-hosted assets) |
| Hardcoded secrets family | Production fail-closed for all runtime secrets; F-23 staging key; dev demo constants documented-by-design (F-02) |
| DoS (HTTP flood/slowloris/XML bomb/ReDoS/zip bomb/large payloads) | F-16 (no body limits, per-process limiter memory, unthrottled quote); no ReDoS patterns found (regexes bounded); no archive extraction |
| Memory corruption/buffer overflow/format string/UAF | N/A (TypeScript/Bun managed runtime) |
| Side channels (Spectre/Rowhammer/power) | N/A (sandbox; no crypto side-channel surface — timing equalization actually implemented for auth) |
| AI/LLM attacks (~200 entries incl. prompt injection, agentic, MCP) | **N/A today** — `z-ai-web-dev-sdk` installed but **zero imports**; no LLM features exist; chat auto-reply is a dormant static template. Attack surface will materialize only if/when LLM features are added (inputs that would feed prompts: product text, reviews, chat bodies — all currently React-escaped) |
| Cloud/K8s/container/IaC | N/A (no K8s/Terraform/Docker deploy files in repo; sandbox) |
| CI/CD exposure | N/A (no Jenkins/GitLab runners in repo) |
| Mobile (Capacitor) | Mostly CLEAN (no deep links, no cleartext, no exported components beyond launcher); F-22 allowBackup |
| Web3/Blockchain (~200 entries) | **N/A** — no blockchain/wallet/crypto features exist |
| Compliance/privacy (PII in logs, tracking without consent) | PII exports RBAC-gated + audited; activity logs store no plaintext secrets; account deletion/anonymization implemented (PDPA export exists) |

**N/A totals:** ~230 list entries are architecturally impossible (Web3, memory corruption, K8s, XML/SOAP, JWT, LDAP…). ~72 applicable categories were audited in depth; 20 categories produced findings (F-01..F-30); the rest verified clean.

---

## 7. TEST ARTIFACTS CREATED DURING AUDIT (full disclosure)

- Shopper account **`audit-newprobe@example.com`** (created by the enumeration control probe — register returns 200 for fresh emails). Safe to delete.
- Failed-login probes against **`audit-probe@example.com`** / **`audit-probe2@example.com`** (nonexistent; no accounts created; rate-bucket entries expire).
- Read-only probes: quote/coupon oracle (3 codes), market/home fetch, health/dev-accounts/headers/codebase-summ fetches, payment-ref 404 probe, metrics 403/503 probe.
- **`POST /api/shipping/tick` fired once** — returned `advanced:0` (no shipments were in transit; no data mutated).
- **`POST /api/cron/session-purge` fired once** — returned `throttled:true, purged:0` (no data mutated). `health-watch` fired once (read-only check).
- No orders/payments/refunds were created, forged, or modified. No fixes applied.

---

## 8. RECOMMENDED REMEDIATION ORDER (NOT applied — plan only)

**Tier 0 — deployment posture (kills findings 1–5 instantly, zero code risk):**
1. Set `NODE_ENV=production` semantics for anything publicly reachable, or at minimum unset `NOMOFEE_SHOW_DEV_LOGIN_CREDENTIALS` and set `CRON_REQUIRE_SECRET=1` + `PSP_WEBHOOK_SECRET` on the preview deployment.
2. Remove `/codebase-summ.txt` from `public/` and re-run the leak scan (`scripts/readiness/phase3-work2-public-leak-scan.ts`).
3. Add a production/non-dev gate to `POST /api/shipping/tick` (or move behind cron-auth like its siblings).
4. Rotate anything the dev-accounts endpoint exposed (admin/seller/shopper passwords) once the flag is off; purge git history for `.staging-mfa-key` and rotate the affected staging MFA key.

**Tier 1 — high-value code fixes:**
5. Rate-limit `/api/checkout/quote` (per-IP + per-code-failure) and enforce `perCustomerLimit` by counting `CouponRedemption` per customer email.
6. Bind guest idempotent replay to the OTP-verified guest email (not `null` shopperId).
7. Account lockout or progressive delay on repeated failed logins per credential; consider trusting only the edge-set XFF (ignore inbound XFF entirely since Caddy overwrites it).
8. Verify `lodash@4.18.1` provenance; replace with `4.17.21` (or remove — it is unimported).
9. Set `CSP_FRAME_ANCESTORS` for production + `poweredByHeader:false`.

**Tier 2 — hygiene:**
10. Request-body size limit at the edge; global cheap rate limit for public GETs; move order-status state machine into `transitionOrder`; PNG/JPEG magic-byte allowlist for POD; digit-strip `wa.me` in pdp sections; `android:allowBackup="false"`; bind scheduler status port to loopback; implement-or-remove the dead `ApiKey` model + misleading UI; extend self-review block beyond email equality; pin `Origin: null` reflection out of production.

---

*End of report. No code, configuration, or data was changed as part of this audit (aside from the benign probe artifacts disclosed in §7).*

---

## 9. REMEDIATION STATUS (2026-11-13 — operator-authorized fix pass)

**Mode:** all Tier-0 + Tier-1 + most Tier-2 findings fixed and live-verified on the sandbox deployment. Nothing was done in "stealth": every change is annotated `SECURITY_AUDIT F-xx` in the source.

### Fixed + live-verified by active probing

| ID | Fix applied | Verification |
|---|---|---|
| F-01 | `NOMOFEE_SHOW_DEV_LOGIN_CREDENTIALS` removed from `.env` **and** `upload/.env.vault` (self-heal source) — route now fails closed | `GET /api/auth/dev-accounts` → **404**; dev quick-login panel renders nothing (graceful) |
| F-02 | Strong random `PSP_WEBHOOK_SECRET` set in `.env` + vault — public `sm_webhook_secret_demo` fallback is dead; forged HMACs no longer validate | Secret live in process (cron/webhook gating proves env picked up); simulate rail unaffected (does not use the secret) |
| F-03 | Strong random `CRON_SECRET` set in `.env` + vault; scheduler restarted and now sends `x-cron-secret` on every tick | Anonymous `POST /api/cron/session-purge` → **403**; with secret → 200 `auth:"secret-required"`; scheduler ticks all 200 in dev.log |
| F-04 | `/api/shipping/tick` now gated by `assertCronAuth` (was the only unauthenticated DB-mutating route) | Anonymous → **403**; with secret → 200; no frontend caller existed (verified) |
| F-05 | `public/codebase-summ.txt` + root copy deleted (git deletions staged) | `GET /codebase-summ.txt` → **404** |
| F-06 | `/api/checkout/quote`: 60 req/min/IP + 10 invalid-coupon/min/IP failure bucket + `[A-Z0-9_-]{3,24}` format gate BEFORE the DB lookup | 61st rapid quote → **429**; 11th invalid code → **429**; malformed codes die pre-DB with a uniform reason (anti-enumeration) |
| F-07 | Per-credential login lockout engine (`src/lib/rate-limit.ts`): 10 failed passwords / 15 min → 15-min lock, **fails closed** (correct password included), spread across IPs by design; wired into all 3 login routes (success clears, portal-mismatch does not) | 10 failures across 10 rotating XFF IPs → 401s; 11th → **429 ACCOUNT_LOCKED** (900s). Direct-path XFF spoofing now moot for credential guessing |
| F-16 | Global 8 MB API body ceiling in `proxy.ts` (413 before any handler buffers) + hard 999-per-line qty cap in both pricing validators | 9 MB real body → **413**; qty 10^15 → **400 INVALID_QTY "capped at 999"** |
| F-17 | Webhook URL registration (POST create + PATCH update) runs `validateHop` from safe-fetch: loopback/private/link-local/metadata IP-literals + URL credentials rejected at registration (DNS pinning stays at delivery) | `127.0.0.1`, `169.254.169.254`, `10.0.0.5`, `user:pass@…` all → **400** (live seller session) |
| F-19 | CSRF gate step (6) tightened: requests carrying a **Cookie** header with neither Origin nor Sec-Fetch-Site are now rejected (legacy redirect/form CSRF vectors); genuine non-browser callers (no cookies) unaffected | Cookie+no-attribution POST → **403 CSRF_REJECTED**; same POST without cookie → normal 401; scheduler curl unaffected |
| F-24 | Phantom `lodash@4.18.1` removed from package.json; lock re-resolved to genuine **4.17.21** from the public registry | `bun.lock` + node_modules confirm 4.17.21 with proper integrity hash |
| F-25 | `poweredByHeader: false` in next.config.ts | `X-Powered-By` absent from live responses |
| F-10 | `/api/health?fresh=1` (uncapped ~1.2s forced recompute) now throttled 10/min/IP; `hardProblems` entries redacted (count preserved). `nodeEnv`/`dbFingerprint` retained: the k6 target-guard and staging preflight REFUSE to run without them (documented operator tooling tradeoff) | 11th forced recompute → **429** |
| F-21 | PDP WhatsApp link now digit-stripped exactly like the storefront widget (empty → button hidden) | Live PDP href = `https://wa.me/60123456789?text=…` (digits only) |
| F-29 | Seller "API keys (lite)" relabeled honestly: amber **"Demo preview — not enforced"** badge + copy stating the backend does not validate the tokens; mint switched from `Math.random` to CSPRNG | Integrations page renders with the badge (live UI check) |

### Fixed by code (not separately live-fired)

| ID | Fix applied |
|---|---|
| F-11 | Guest idempotent replay now requires a valid `gcv:v1` guest-verification token (constant-time MAC + expiry) bound to the ORIGINAL order's contact email — an anonymous holder of a bare Idempotency-Key gets 403 on both the PaymentGroup and legacy Order replay rails. Guest body is parsed only on that branch (single-read contract preserved) |
| F-12 | `perCustomerLimit` enforced: `couponVerdict` consults the email's `CouponRedemption` count (enforced authoritatively at checkout-create for account + OTP-verified guest emails; signed-in quote previews enforce it too — guest quotes defer to create, documented) |
| F-14 | Self-review block extended beyond the seller login email to include `store.supportEmail` (normalized); sybil-tier residual documented in the route |
| F-18 | Import tracking-token compare now sha256 + `timingSafeEqual` (length leak removed; token-in-URL kept as documented UX tradeoff) |
| F-20 | POD proof restricted to `data:image/(png|jpe?g|webp|gif);base64` with **magic-byte sniff** of the decoded header (SVG and mislabeled payloads rejected). Canvas producer emits image/jpeg — compatible |
| F-22 | `android:allowBackup="false"` in AndroidManifest (localStorage session tokens out of device backups) |
| F-26 | Cart/device token fallback mint: `crypto.getRandomValues` before the (now last-resort-only) `Math.random` tier |
| F-27 | Admin settings PUT: brand-new unknown keys rejected (`UNKNOWN_SETTING` — registry-known or existing rows only) + `psp.mock.enabled` writes blocked in production (`PROTECTED_SETTING` — deploy-time control) |
| F-28 | Payment capability URLs throttled: `GET /payments/[ref]` 60/min/IP, `POST …/retry` 10/min/IP |
| F-23 | `.staging-mfa-key` rotated to fresh 64-hex material, `git rm --cached`, added to `.gitignore` (leaked value now useless). **History purge remains a manual follow-up** (filter-repo/force-push when convenient — rotation already defangs the old value) |
| F-30 | Chat-hub CORS: reflection mode no longer sends `credentials: true` (token rides in the CONNECT payload, not cookies); explicit allowlists keep credentials. `CHAT_CORS_ALLOWED_ORIGINS` knob documented as the production setting |
| — | Scheduler status server (`:3005`) now binds **127.0.0.1** only (loopback hardening, Tier-2 item) |

### Accepted / deferred (with rationale)

| ID | Rationale |
|---|---|
| F-08 | Account enumeration via register 409 — accepted tradeoff per audit §3 (uniform responses elsewhere; registration UX needs the duplicate-email signal) |
| F-09 | Framing stays open **by design**: the preview panel embeds the app cross-site. `CSP_FRAME_ANCESTORS` knob is implemented and deployment-ready — set it the moment the embedder origin is a known deployment parameter |
| F-13 | localStorage Bearer bridge + `unsafe-inline` CSP — architectural (preview-panel embedding requires it). Compensating controls verified: no user-reachable XSS sink exists (audit §5.5) |
| F-15 | Seller self-deliver → commission clock — existing mitigations (payout hold-days + admin refunds) documented; business-flow change deliberately not made |
| F-27 (partial) | Live admin PUT probe was blocked by the platform's own admin-MFA policy (both seeded admins require MFA) — the block is code-reviewed; MFA posture itself is evidence the F-01 credential leak was serious |

### Operational notes
- `.env` AND `upload/.env.vault` were both edited (ensure-env self-heals from the vault at every dev boot — editing only one would have reverted).
- The dev server picked up the new env, and the expiry-scheduler was restarted (its `bun --hot` watcher had not re-read `.env`); it now ticks all 8 cron rails with the shared secret (dev.log: all 200).
- Sandbox login convenience changes: the dev quick-login panel is gone (endpoint 404s). Sign in manually with the documented credentials (admin/seller/shopper demo accounts unchanged). Note the sandbox DB has PRE-EXISTING shopper shadow accounts for all seed-seller emails (created Nov 6 during earlier test phases) — unified login for those emails returns 409 ACCOUNT_TYPE_AMBIGUOUS; pass `portal:"seller"` (API) or use the portal picker. This data state predates the remediation.
- Session artifacts from verification: `audit-lock@example.com` / `audit-lock2@example.com` are locked-out NONEXISTENT test emails (auto-expire; no accounts); rate-bucket entries (8.8.8.8, 9.9.9.1, 5.5.5.5, 7.7.7.x, 6.6.6.x) expire within their windows; no orders/payments/refunds were touched.
