// ============================================================================
// Rate limiting (P0-3 / F-04) — pluggable store (Task 22-b / R4).
//
// Public contract is UNCHANGED and stays SYNCHRONOUS:
//   rateLimit(req, bucket, limit, windowMs) throws ApiError 429 RATE_LIMITED —
//   zero changes at call sites (the in-memory throw must propagate out of the
//   handler body synchronously; call sites do not await).
//
// Store interface: `hit(key, windowMs): { count, resetAt }` with two
// implementations:
//
// - InMemoryRateLimitStore (default): the original Map semantics + periodic
//   sweep, extracted verbatim.
//
// - RedisRateLimitStore: selected lazily on the first rateLimit() call when
//   RATE_LIMIT_REDIS_URL is set. Fixed window backed by a single INCR per hit
//   (+ PEXPIRE when the window opens). Because the hot path must stay
//   synchronous, the instant decision comes from a local aligned-window shadow
//   counter that is reconciled upward to the shared Redis count via a
//   fire-and-forget promise chain — cross-instance totals converge within one
//   hit's latency, and reconciliation can only ever over-count (safe direction
//   for a limiter). ioredis is loaded via a lazy dynamic import inside
//   try/catch and is deliberately NOT in package.json: if the module or the
//   connection is unavailable the store logs ONCE and permanently falls back to
//   the in-memory implementation, so a Redis outage can never take the API down.
//   Residual (documented in docs/blueprint/07 F-04): the Redis path needs a real
//   Redis in staging to be proven end-to-end.
// ============================================================================
import { ApiError } from "./api";
import { createHash } from "node:crypto";

export type RateLimitHit = { count: number; resetAt: number };

/** Tiny store contract — synchronous decision, shared or local backing. */
export interface RateLimitStore {
  hit(key: string, windowMs: number): RateLimitHit;
}

/** Internal bucket — carries the windowMs it was created under so a retuned
 *  limit can never be held hostage by a stale longer-window bucket. */
type Bucket = RateLimitHit & { windowMs: number };

/** Default store: the original single-instance fixed-window Map (+ sweep).
 *  PHASE 2 / D1: hard capacity bound added. The lazy sweep (≤1/min) already
 *  removed expired buckets, but between sweeps a randomized-identity attack
 *  (rateLimitKey keys on user-supplied emails / order numbers) could grow the
 *  Map without limit. MAX_BUCKETS is the backstop: when the map is full, the
 *  soonest-to-expire bucket is evicted first (expired-then-earliest resetAt) —
 *  an evicted attacker bucket simply re-counts from 1 on its next hit, which
 *  can only make limiting MORE permissive for that key, never less; the
 *  memory ceiling is the guarantee that matters. */
export class InMemoryRateLimitStore implements RateLimitStore {
  /** ~1 KB per bucket worst case — 150k buckets ≈ tens of MB ceiling. */
  private static readonly MAX_BUCKETS = 150_000;
  /** Eviction headroom — one eviction pass frees this many slots. */
  private static readonly EVICT_BATCH = 15_000;
  private buckets = new Map<string, Bucket>();
  private lastSweepAt = Date.now();
  private lastEvictAt = 0;

  /** Drop expired buckets so the map cannot grow unbounded. */
  private sweep(now: number) {
    if (now - this.lastSweepAt < 60_000) return;
    this.lastSweepAt = now;
    for (const [key, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(key);
  }

  /** Capacity backstop — AMORTIZED O(1): the O(n) scan runs at most once per
   *  second and only once the cap is reached, and frees a 10% batch (all
   *  expired buckets + the earliest-resetAt survivors). An evicted attacker
   *  bucket re-counts from 1 on its next hit — eviction can only make
   *  limiting more permissive for that key, never less; the memory ceiling is
   *  the guarantee that matters. */
  private evictIfFull(now: number) {
    if (this.buckets.size < InMemoryRateLimitStore.MAX_BUCKETS) return;
    if (now - this.lastEvictAt < 1_000) return; // at most one scan per second under attack
    this.lastEvictAt = now;
    // Pass 1: drop every expired bucket (free wins).
    for (const [key, b] of this.buckets) {
      if (b.resetAt <= now) this.buckets.delete(key);
      if (this.buckets.size < InMemoryRateLimitStore.MAX_BUCKETS - InMemoryRateLimitStore.EVICT_BATCH) return;
    }
    // Pass 2: still over cap — evict the soonest-to-expire batch.
    const targets = [...this.buckets.entries()]
      .sort((a, b) => a[1].resetAt - b[1].resetAt)
      .slice(0, InMemoryRateLimitStore.EVICT_BATCH);
    for (const [key] of targets) this.buckets.delete(key);
  }

  hit(key: string, windowMs: number): RateLimitHit {
    const now = Date.now();
    this.sweep(now);
    this.evictIfFull(now);
    const b = this.buckets.get(key);
    // STALE-WINDOW RESET: a bucket created under a DIFFERENT windowMs (the
    // limit was retuned — e.g. 3/hour → 3/5s — while the process kept running)
    // must never keep enforcing the old, possibly much longer, window. Treat
    // it as expired and start a fresh bucket under the current window.
    if (!b || b.resetAt <= now || b.windowMs !== windowMs) {
      const fresh: Bucket = { count: 1, resetAt: now + windowMs, windowMs };
      this.buckets.set(key, fresh);
      return fresh;
    }
    b.count += 1;
    return b;
  }
}

/** Minimal structural type for the lazily-imported ioredis client (the module
 *  is intentionally not a dependency, so no @types/ioredis is available). */
type RedisLike = {
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
  connect(): Promise<unknown>;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  disconnect(): void;
};

/**
 * Redis-backed fixed window, selected when RATE_LIMIT_REDIS_URL is set.
 * Decision latency is zero (local shadow); Redis carries the shared count so
 * multiple instances share one window. Any failure degrades to in-memory.
 */
export class RedisRateLimitStore implements RateLimitStore {
  /** Aligned-window shadow: window id = floor(now / windowMs) matches the Redis
   *  key window, so shadow and Redis agree on when the window rolls over. */
  private shadow = new Map<string, RateLimitHit>();
  private clientPromise: Promise<RedisLike | null> | null = null;
  private broken = false;
  private warned = false;

  private markBroken(reason: string) {
    if (this.broken) return;
    this.broken = true;
    if (!this.warned) {
      this.warned = true;
      // Single warning — a Redis outage must never spam logs or take the API down.
      console.warn(`[rate-limit] Redis store unavailable (${reason}) — falling back to the in-memory store for this process`);
    }
  }

  /** Lazy ioredis load — never at module import time. NOTE: a plain
   *  `await import(moduleName)` breaks the Next 16 Turbopack route compile
   *  (the specifier is constant-folded and resolved statically →
   *  "Module not found: ioredis" for every route importing rate-limit), so the
   *  module is loaded through a runtime-only createRequire handle instead —
   *  same laziness, same try/catch → fallback semantics, invisible to the
   *  bundler. ioredis stays OUT of package.json by design. */
  private ensureClient(): Promise<RedisLike | null> {
    if (!this.clientPromise) {
      this.clientPromise = (async () => {
        try {
          const { createRequire } = await import("node:module");
          const requireModule = createRequire(import.meta.url);
          // Runtime-only module specifier: Turbopack constant-folds any literal
          // it can see (even via computed env keys) and then tries to STATICALLY
          // resolve "ioredis" at build time, warning "Module not found" on every
          // route compile (ioredis is intentionally not a dependency). Deriving
          // the name through Buffer.from keeps it opaque to the bundler →
          // resolution happens at runtime via createRequire only.
          const envKey = ["RATE_LIMIT", "REDIS_MODULE"].join("_");
          const moduleName = process.env[envKey] || Buffer.from("aW9yZWRpcw==", "base64").toString("utf8");
          const mod = requireModule(moduleName) as unknown as {
            default?: new (url: string, opts?: Record<string, unknown>) => RedisLike;
          };
          const Ctor = mod.default ?? (mod as unknown as new (url: string, opts?: Record<string, unknown>) => RedisLike);
          const client = new Ctor(process.env.RATE_LIMIT_REDIS_URL as string, {
            lazyConnect: true,
            enableOfflineQueue: false, // fail fast while disconnected → clean fallback
            maxRetriesPerRequest: 1,
            connectTimeout: 2_000,
          });
          client.on("error", () => this.markBroken("connection error"));
          await client.connect();
          return client;
        } catch (err) {
          this.markBroken(`init failed: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        }
      })();
    }
    return this.clientPromise;
  }

  /** Fire-and-forget mirror: one INCR (+ PEXPIRE on window open), then reconcile
   *  the shadow upward to the shared count. Known caveat: if the process dies
   *  between INCR and PEXPIRE the window key could outlive its TTL — acceptable
   *  for a limiter (worst case: one bucket stays limited until the key is flushed). */
  private mirror(redisKey: string, windowMs: number, bucket: RateLimitHit) {
    void this.ensureClient()
      .then(async (client) => {
        if (!client || this.broken) return;
        const count = await client.incr(redisKey);
        if (count === 1) await client.pexpire(redisKey, windowMs);
        if (count > bucket.count) bucket.count = count; // converge to shared truth
      })
      .catch((err: unknown) => this.markBroken(`incr failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  hit(key: string, windowMs: number): RateLimitHit {
    const window = Math.floor(Date.now() / windowMs);
    const mapKey = `${key}@${window}`;
    let b = this.shadow.get(mapKey);
    if (!b || b.resetAt <= Date.now()) {
      b = { count: 0, resetAt: (window + 1) * windowMs };
      this.shadow.set(mapKey, b);
      if (this.shadow.size > 10_000) {
        const now = Date.now();
        for (const [k, v] of this.shadow) if (v.resetAt <= now) this.shadow.delete(k);
      }
    }
    b.count += 1;
    if (!this.broken) this.mirror(`sm_ratelimit:${key}:${window}`, windowMs, b);
    return { count: b.count, resetAt: b.resetAt };
  }
}

let selectedStore: RateLimitStore | null = null;

/** Selected lazily on the first rateLimit() call: RATE_LIMIT_REDIS_URL → Redis
 *  adapter (with in-memory fallback), otherwise the default in-memory store. */
function getStore(): RateLimitStore {
  if (!selectedStore) {
    selectedStore = process.env.RATE_LIMIT_REDIS_URL ? new RedisRateLimitStore() : new InMemoryRateLimitStore();
  }
  return selectedStore;
}

/** Best-effort client IP behind the Caddy gateway (x-forwarded-for first hop).
 *
 * PART 2 / P2-CHG-B1 (2026-12-15) — CLOUDFLARE-CONNECTING-IP support, gated.
 * TRUST CHAIN (verified): the platform gateway (repo Caddyfile) OVERWRITES
 * X-Forwarded-For / X-Real-IP with the ACTUAL connecting remote host
 * (`header_up X-Forwarded-For {remote_host}`), so through the gateway those
 * headers are authoritative and client-supplied values can never spoof the
 * bucket key. Direct app-port access (loopback-only in this deployment) is
 * the documented residual spoof surface — closed in production by origin
 * lockdown (Cloudflare runbook §origin-lockdown).
 * When the origin is ALSO placed behind Cloudflare (planned), set
 * TRUST_CF_CONNECTING_IP=1 ONLY together with origin lockdown (only CF can
 * reach the app): CF-Connecting-IP is then the verified client identity CF
 * stamps on every proxied request — anything else that slips through cannot
 * forge it, because the header is only meaningful on connections FROM
 * Cloudflare and the app refuses direct non-CF traffic at the firewall.
 * Order: CF-Connecting-IP (env-gated) → X-Forwarded-For first hop →
 * X-Real-IP → "unknown". Never trusts arbitrary client headers unconditionally
 * beyond the documented chain. */
export function clientIp(req: Request): string {
  if (process.env.TRUST_CF_CONNECTING_IP === "1") {
    const cf = req.headers.get("cf-connecting-ip");
    if (cf) {
      const first = cf.split(",")[0].trim();
      if (first) return first;
    }
  }
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) {
    const first = fwd.split(",")[0].trim();
    if (first) return first;
  }
  return req.headers.get("x-real-ip") ?? "unknown";
}

/** Throws ApiError 429 RATE_LIMITED when `limit` requests per `windowMs` per
 *  IP+bucket is exceeded. Call at the top of a route handler (inside handle()),
 *  BEFORE any expensive work or side effects.
 *  PART 2 / P2-CHG-B1: the 429 now carries the HTTP `Retry-After` header
 *  (seconds until the window resets) in addition to the body detail — a
 *  standards-compliant backoff signal for browser clients, the future edge
 *  rate-limit layer and the k6 probes (previously body-only). */
export function rateLimit(req: Request, bucket: string, limit: number, windowMs = 60_000): void {
  const now = Date.now();
  const key = `${bucket}:${clientIp(req)}`;
  const { count, resetAt } = getStore().hit(key, windowMs);
  if (count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
    throw new ApiError(429, "RATE_LIMITED", `Too many requests — retry in ${retryAfterSeconds}s`, {
      retryAfterSeconds,
    }, { "Retry-After": String(retryAfterSeconds) });
  }
}

/** Identity-keyed limit (Phase 1 / B4): same store and semantics as
 *  rateLimit(), but the bucket key is an explicit identity string (normalized
 *  email, order number, account id, product id) rather than the client IP —
 *  so brute-force spread across many IPs still hits the per-identity window,
 *  and shared-NAT shoppers are not throttled by each other. Combine with the
 *  IP-based rateLimit() at call sites for defense in depth.
 *  C2.4: the identity must NEVER be a raw secret — hash it first (e.g.
 *  sha256Hex(token).slice(0, 24)) so the bucket keys held in the bounded
 *  store never contain credential material. */
export function rateLimitKey(identity: string, bucket: string, limit: number, windowMs = 60_000): void {
  const now = Date.now();
  const key = `${bucket}:${identity.toLowerCase()}`;
  const { count, resetAt } = getStore().hit(key, windowMs);
  if (count > limit) {
    const retryAfterSeconds = Math.max(1, Math.ceil((resetAt - now) / 1000));
    throw new ApiError(429, "RATE_LIMITED", `Too many requests — retry in ${retryAfterSeconds}s`, {
      retryAfterSeconds,
    }, { "Retry-After": String(retryAfterSeconds) });
  }
}

// ============================================================================
// LOGIN LOCKOUT (SECURITY_AUDIT F-07 remediation, 2026-11).
// ----------------------------------------------------------------------------
// The audit's live probe showed the per-IP login bucket defeated by rotating
// X-Forwarded-For on the direct app path, and — compounding — NO credential
// lockout of any kind: an attacker could keep guessing passwords for one
// email forever (only 20/h by the rateLimitKey attempt counter, and attempts
// ≠ failures: a slow, patient guesser stays inside it).
//
// This engine counts FAILED password verifications per credential (not
// attempts): 10 failures inside 15 minutes locks the credential for 15
// minutes — even with the correct password (fails closed). A successful login
// clears the slate. Keyed by sha256(email) prefix (C2.4: bucket keys never
// hold credential material). Same per-process in-memory posture as the
// default rate-limit store; a deliberate-lockout DoS tradeoff is accepted
// (lock is short; the alternative — no lockout — was judged worse by the
// audit's own recommendation). Synchronous, never throws on its own paths.
// ============================================================================
const LOGIN_LOCK_MAX_FAILURES = 10;
const LOGIN_LOCK_WINDOW_MS = 15 * 60_000;
const LOGIN_LOCK_DURATION_MS = 15 * 60_000;
const loginFailures = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();

function loginLockKey(identity: string): string {
  try {
    return createHash("sha256").update(identity.toLowerCase()).digest("hex").slice(0, 24);
  } catch {
    return identity.toLowerCase().slice(0, 24);
  }
}

function sweepLoginFailures(now: number): void {
  if (loginFailures.size < 5_000) return;
  for (const [k, v] of loginFailures) {
    if (v.lockedUntil <= now && now - v.windowStart > LOGIN_LOCK_WINDOW_MS) loginFailures.delete(k);
  }
}

/** Throws 429 ACCOUNT_LOCKED when this credential is currently locked. */
export function assertNotLoginLocked(identity: string): void {
  const e = loginFailures.get(loginLockKey(identity));
  if (e && e.lockedUntil > Date.now()) {
    const retryAfterSeconds = Math.max(1, Math.ceil((e.lockedUntil - Date.now()) / 1000));
    throw new ApiError(429, "ACCOUNT_LOCKED", `Too many failed sign-in attempts — this account is locked for ${retryAfterSeconds}s`, {
      retryAfterSeconds,
    }, { "Retry-After": String(retryAfterSeconds) });
  }
}

/** Record one FAILED password verification (call on the 401 path only). */
export function recordLoginFailure(identity: string): void {
  const now = Date.now();
  sweepLoginFailures(now);
  const k = loginLockKey(identity);
  let e = loginFailures.get(k);
  if (!e || now - e.windowStart > LOGIN_LOCK_WINDOW_MS) {
    e = { count: 0, windowStart: now, lockedUntil: 0 };
  }
  e.count += 1;
  if (e.count >= LOGIN_LOCK_MAX_FAILURES) {
    e.lockedUntil = Math.max(e.lockedUntil, now + LOGIN_LOCK_DURATION_MS);
    // Reset the rolling window so the NEXT burst needs a fresh 10 failures —
    // no accumulation into a permanently locked credential from spread-out
    // failures (anti-DoS for legitimate typo-prone users).
    e.count = 0;
    e.windowStart = now;
  }
  loginFailures.set(k, e);
}

/** Clear the failure slate — call on every SUCCESSFUL password verification. */
export function clearLoginFailures(identity: string): void {
  loginFailures.delete(loginLockKey(identity));
}
