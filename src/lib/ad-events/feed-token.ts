// ============================================================================
// AD-RETARGETING — HMAC-signed catalog feed tokens (workplan T-P2-FEED-1).
// No schema change: token = hex HMAC-SHA256(secret, "feed:" + scope) where
// scope = storeId (vendor feed) or "platform" (platform feed).
//
// Secret source:
//   1. FEED_TOKEN_SECRET env (production — set it; see .env.example)
//   2. Sandbox fallback: key derived from IMPORT_TOKEN_ENC_KEY (the sandbox's
//      deterministic per-deployment dev key, src/lib/secretbox.ts) — documented
//      so operators know rotating IMPORT_TOKEN_ENC_KEY rotates feed tokens.
//   3. Last-resort dev constant (local-only sandbox; never production).
// ============================================================================

import crypto from "node:crypto";

function feedSecret(): string {
  const direct = process.env.FEED_TOKEN_SECRET;
  if (direct && direct.length >= 16) return direct;
  const base = process.env.IMPORT_TOKEN_ENC_KEY;
  if (base && base.length >= 16) {
    return crypto.createHash("sha256").update(`nomofee-feed:${base}`).digest("hex");
  }
  // PRODUCTION GUARD (2026-12-29): the dev constant is public source —
  // tokens signed with it would be forgeable by anyone reading the repo.
  // (IMPORT_TOKEN_ENC_KEY is boot-fatal-mandatory in production, so a
  // healthy deploy never reaches this branch; the throw covers broken ones.)
  if (process.env.NODE_ENV === "production") {
    throw new Error("FEED_TOKEN_SECRET_UNSET: feed tokens require FEED_TOKEN_SECRET (or IMPORT_TOKEN_ENC_KEY) in production");
  }
  return crypto.createHash("sha256").update("nomofee-feed-dev-secret").digest("hex");
}

function hmac(scope: string): string {
  return crypto.createHmac("sha256", feedSecret()).update(`feed:${scope}`).digest("hex");
}

/** Signed token for a VENDOR feed (scope = storeId). Shown to the seller in Growth & Ads. */
export function feedTokenFor(storeId: string): string {
  return hmac(storeId);
}

/** Signed token for the PLATFORM feed (ops use — generate via scripts/feed-token.ts or admin). */
export function platformFeedToken(): string {
  return hmac("platform");
}

/** Constant-time verification of a feed token for the given scope. */
export function verifyFeedToken(scope: string, token: string): boolean {
  if (!token || token.length !== 64 || !/^[a-f0-9]+$/.test(token)) return false;
  const expected = hmac(scope);
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(token, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
