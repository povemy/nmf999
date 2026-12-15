# NOMOFEE — Cloudflare Edge Runbook (Part 2 deliverable)

**Status: NOT YET APPLIED — no Cloudflare zone exists for NOMOFEE as of 2026-12-15.** This runbook is the exact, evidence-derived configuration to apply when the zone is created. Every threshold below cites its measurement source (Part 1 report / Part 2 probes). Nothing here is speculative; where a capability depends on the Cloudflare plan tier actually purchased, it is marked `[plan-dependent]`.

The application side is ALREADY done (verified live, this repo, 2026-12-15):

| App-side primitive | State |
|---|---|
| Public route cache policy (`Cache-Control: public, max-age=…, s-maxage=…, stale-while-revalidate=…`) | Emitted by all 9 public catalogue routes (P2-CHG-A3) |
| Private route policy (`Cache-Control: private, no-store`) | Default on every envelope response incl. errors (P2-CHG-A1) |
| `/uploads/**` immutable objects | `public, max-age=31536000, immutable` (uuid-addressed, never overwritten — verified in `src/lib/storage/index.ts`; P2-CHG-A4) |
| Bounded provider-call latency (so the edge never proxies a hung origin call) | Curlec 10 s / EasyParcel 15 s fetch timeouts (P2-CHG-E1) |
| `Retry-After` on all 429/503 busy responses | Present (P2-CHG-B1/C) — Cloudflare respects it for its own retry hints |
| Origin admission control | checkout 6 / payment-webhook 4 / EasyParcel-booking 2 in-flight (P2-CHG-C) |

---

## 1. Pre-flight facts (measured, Part 1 + Part 2)

- **No real production VPS exists yet** — the deployment target is ONE webhost (Node standalone, 290 API routes) + Supabase Postgres via Supavisor session pool (6 connections/process). The preview sandbox used for measurement is 2 vCPU / 4 GB.
- **Measured origin behaviour under burst (the numbers the thresholds below derive from):**
  - Checkout create: 8 and 16 concurrent → 100% success (4.7–5.5 s walls); historically 40 concurrent → 17 raw 500s before the admission gate existed. Gate now 6 in-flight + queue 32.
  - Payment webhooks: 20 concurrent first-time deliveries → before gate: 2× tx-retry-exhausted + 1× 500; with gate (4 in-flight): 19/20 processed, 1 clean retryable 503, ≥2 pool connections always free.
  - Cache stampede: 16 concurrent cold identical requests collapsed from 16 loader executions to 2 by single-flight (P2-CHG-A2).
  - Route latency floor: every DB statement ≈ 44 ms network RTT in the sandbox (a production deployment co-locating app+DB changes absolute numbers entirely — re-measure before treating any sandbox number as a production threshold).
- **Never trust unmeasured capacity:** Cloudflare in front does NOT increase origin capacity (safety rule 12).

## 2. Zone setup (day 1)

1. Add the site to Cloudflare (Free/Pro as chosen; Pro recommended for WAF custom rules + rate-limiting queries `[plan-dependent]`).
2. DNS records: `A <apex + www> → <webhost IP>` **Proxied (orange cloud)**. Do NOT proxy anything you cannot afford to cache-log (none exists today).
3. SSL/TLS mode: **Full (strict)** — the origin terminates TLS via Caddy (the repo Caddyfile's commented TLS site block becomes live; see its inline template). Never "Flexible".
4. Enable **Always Use HTTPS**, HSTS is already emitted by the app (`max-age=31536000`, no includeSubDomains by design).
5. **Purge on deploy**: add `curl -X POST "https://api.cloudflare.com/client/v4/zones/<zone>/purge_cache" -H "Authorization: Bearer <token>" -d '{"purge_everything":true}'` to the deployment runner's post-activate step (origin content changes without new URLs: homepage HTML + `/api/market/*` bodies; immutable assets never need purging).

## 3. Cache Rules (exact expressions)

Create these Cache Rules in order (first-match wins):

| # | Expression | Setting |
|---|---|---|
| 1 | `(http.host eq "<app-domain>") and (starts_with(http.request.uri.path, "/api/auth/") or starts_with(http.request.uri.path, "/api/me/") or starts_with(http.request.uri.path, "/api/admin/") or starts_with(http.request.uri.path, "/api/store/") or starts_with(http.request.uri.path, "/api/checkout/") or starts_with(http.request.uri.path, "/api/webhooks/") or starts_with(http.request.uri.path, "/api/shipping/") or starts_with(http.request.uri.path, "/api/orders/") or starts_with(http.request.uri.path, "/api/cart"))` | **Bypass cache** — these are authed/mutation surfaces; the app already emits `private, no-store` (P2-CHG-A1) but belt-and-braces at the edge |
| 2 | `(http.host eq "<app-domain>") and (starts_with(http.request.uri.path, "/api/market/") or starts_with(http.request.uri.path, "/api/sf/"))` | **Eligible for cache; Respect origin cache-control** — the routes emit `s-maxage` 30–60 + SWR (P2-CHG-A3). Tag-based app invalidation (30–60 s TTL + bust-on-mutation) bounds staleness; deploy purge covers releases |
| 3 | `(http.host eq "<app-domain>") and starts_with(http.request.uri.path, "/uploads/")` | Eligible; **Edge TTL: 1 year** (origin already emits immutable — redundant here but self-consistent) |
| 4 | `(http.host eq "<app-domain>") and (starts_with(http.request.uri.path, "/_next/static/") or starts_with(http.request.uri.path, "/api/img/"))` | Eligible; Respect origin (framework hashed assets + placeholder SVGs are immutable) |
| 5 | Fallback (no rule matches) | Default Cloudflare behaviour (HTML/API not cached by default — correct for `/` SSR HTML which is per-user-identical but cookie-dependent) |

**Verification after applying:** `curl -sD - https://<domain>/api/market/home` → expect `cf-cache-status: HIT` on the second call; `curl -sD - https://<domain>/api/me/profile` (unauthenticated) → `cf-cache-status: BYPASS/DYNAMIC` + `cache-control: private, no-store`.

**Public/private separation test (mandatory after setup):** log in as shopper A in a browser; confirm `cf-cache-status` on `/api/me/*` responses is never `HIT` for a second session; confirm one user's cart response can never be replayed to another (the P2-CHG-A1 no-store default is the guarantee; rule #1 is the edge-side lock).

## 4. Rate-limiting rules (edge layer, complements app limits)

The app already enforces per-route limits (93+ routes, 429 + Retry-After). Edge rules absorb L7 floods before they reach the origin:

| Rule | Expression | Period | Threshold | Action |
|---|---|---|---|---|
| Login/register abuse | `(http.request.uri.path contains "/api/auth/login") or (path contains "/api/auth/register") or (path contains "forgot-password")` | 1 min | 20 requests / IP `[plan-dependent: Pro+]` | Managed challenge (Turnstile) |
| Checkout flood | `path contains "/api/checkout/create"` | 1 min | 60 / IP | Block (origin admission gate + idempotency handle the rest) |
| Webhook ingress | `path contains "/api/webhooks/payments"` | 1 min | 120 / IP (provider egress IPs only — pair with §5 allowlist if Curlec publishes IP ranges) | Skip (don't block the PSP itself without the allowlist) |
| Global API flood | `path starts_with "/api/"` | 10 s | 300 / IP | Managed challenge |

Thresholds derive from measured legitimate journeys (login = 10/min app limit with email+lockout backstops; checkout 60/min covers a determined buyer with retries; the app's own limiter remains the authority — the edge is the volumetric shield).

## 5. Origin lockdown (strict order of operations)

> **WARNING:** apply step 5.3 LAST. Doing it before 5.1/5.2 locks out the operator.

1. **Authenticated Origin Pulls [plan-dependent]:** Cloudflare zone → SSL/TLS → Origin Server → "Authenticated Origin Pulls" → enable; on the Caddyfile site block add `tls_client_auth` verification against the Cloudflare origin-pull CA (Caddy supports client cert verification; mount the CF origin-ca root as trusted). This makes the origin REJECT any TLS connection that did not come from Cloudflare, cryptographically — the strongest lockdown.
2. **Firewall allowlist:** host firewall (nftables/ufw) allows inbound 80/443 ONLY from [Cloudflare IP ranges](https://www.cloudflare.com/ips/) + the operator's break-glass IP; everything else dropped. Keep SSH on a non-default port bound to the break-glass rule only.
3. **Close direct app access:** the app port (3000) must bind 127.0.0.1 only (already true in this repo's preview stack; verify on the production host) and Caddy is the only TLS terminator. After this, X-Forwarded-For/X-Real-IP written by Caddy are authoritative (client-supplied XFF can never reach the app — closes the spoof surface documented in `lib/rate-limit.ts`).
4. **Break-glass:** one allowed non-CF IP (the operator's) in the firewall + Caddy basic-auth on `/api/admin/*` off-path — documented so recovery is never lost.
5. **Then and only then** set `TRUST_CF_CONNECTING_IP=1` in the app `.env` (P2-CHG-B1): client identity for rate limiting comes from the verified CF-Connecting-IP header. Order matters: without lockdown, that header would be attacker-controllable on direct hits.

**Verification:** from a non-allowlisted machine, `curl -k https://<origin-ip>:443/` must fail/timeout; through the zone it must serve. `curl https://<domain>/api/market/home` from two different IPs must produce two different rate-limit buckets.

## 6. WAF + bot posture

- Managed ruleset: ON (default sensitivity; log-only for week 1, then block on confirmed false-positive-free rules).
- Bot Fight Mode ON for the zone (shoppers' browsers pass; the chat hub's socket.io path `/api/chat/hub-auth` is an XHR — verify it is not challenged; exempt `path eq "/socket.io/"` custom rule if challenged — the browser client connects via the gateway `XTransformPort` pattern locally, via the domain in production).
- **Turnstile [plan-dependent]:** on the login + registration + guest-order-OTP forms (managed challenge covers most cases; explicit Turnstile widget if the plan lacks managed-challenge). Do NOT challenge checkout/payment POSTs — legitimate buyers mid-payment must never be blocked.

## 7. Waiting Room (launch/campaign days only)

**Do not enable for normal traffic** (no evidence of saturation at current traffic; the measured gates handle bursts). Threshold derivation for campaign days:

- Measured checkout capacity (sandbox): 16 concurrent creates, 100% success, ≈5 s walls; admission gate holds origin latency flat at ≤6 in-flight transactions.
- Origin safe-active-users proxy: with ≈90 ms median page interactions and cached catalogue reads offloaded by §3 rule 2, the origin's binding constraint is **transactional writes** (checkout + webhooks ≈ 1.5/s combined, sandbox-measured with 44 ms DB RTT — production with co-located DB will measure 5–10× higher; Part 3 will re-derive on the real host).
- Suggested initial Waiting Room config **for the launch day only**: `total_active_users = <Part 3's measured safe users> × 0.7` (30% headroom below the measured saturation point), `new_users_per_minute = active × 0.4`, session duration 10 min, queue timeout 30 s. These are placeholders until Part 3 measures the REAL host — record the derivation there. Cloudflare Waiting Room `[plan-dependent: Business+]`; the cheaper alternative is the origin's own 503+Retry-After shed path (already live, P2-CHG-C) + edge rate limits §4.
- Queued visitors must not bypass the room to hit APIs: Waiting Room covers the whole host by default; keep §4's checkout/webhook rate rules as the API-side complement.

## 8. What this runbook deliberately does NOT do

- No CDN caching of authenticated responses anywhere (§3 rule 1 + app no-store default).
- No caching of `/` HTML at the edge (SSR shell boots the SPA; per-user cookies ride it) — revisit only with measured evidence.
- No Redis / distributed rate-limit store — REJECTED for the current single-instance topology with evidence (see Phase 2 report §A); the dormant `RedisRateLimitStore` behind `RATE_LIMIT_REDIS_URL` is the designated multi-instance upgrade path (needs a real Redis in staging to prove end-to-end first).
- No edge for the chat socket.io hub in this topology (single instance, no adapter — see Phase 2 report §E for the multi-instance prerequisites).

## 9. Operator checklist when the zone is created

1. Apply §2 (DNS + Full strict + HSTS posture check).
2. Apply §3 cache rules → run the §3 verification curls + public/private separation test.
3. Apply §4 rate rules (log-only for 24 h, then enforce).
4. Apply §5 IN ORDER (origin pull cert → firewall → break-glass → THEN `TRUST_CF_CONNECTING_IP=1`) → run the §5 verification.
5. Deploy-purge step wired into the deployment runner.
6. Record every applied rule + its evidence in the Change Register (new P2 entries).
7. Re-run the Part 2 probes against the live domain (`P2_BASE=https://<domain> bun scripts/p2/stampede-probe.ts`) and re-measure cache hit ratios before declaring the edge layer done.
