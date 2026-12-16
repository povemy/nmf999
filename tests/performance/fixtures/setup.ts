// ============================================================================
// P3 FIXTURES SETUP — [LT]-owned controlled dataset for the tests/performance
// suite (ported from scripts/loadtest-k6/fixtures-setup.ts, the proven
// Phase-6 shape, with two Part 3 additions: the live catalogue slug rotation
// and a SEEDED SESSION POOL).
//   • flash product + variant with controlled stock (default 3000)
//   • contended product (small stock, same store) for same-seller contention
//   • shopper POOL with DB-seeded Sessions (raw tokens exported to fixtures.json
//     as ready cookies): the app's login/register routes are rate-limited
//     10/min per IP (correct production posture — NOT weakened for the test),
//     so journeys receive pre-seeded valid sessions instead of minting them
//     over HTTP. Sessions are real Session rows (sha256-at-rest, shopper type).
// Creates: tests/performance/fixtures/fixtures.json (consumed by k6 setup()).
// Idempotent per RUN_ID. Cleanup ONLY via cleanup.ts with the same RUN_ID.
// Run: RUN_ID=<id> FLASH_STOCK=3000 POOL=40 bun tests/performance/fixtures/setup.ts
// @ts-nocheck
import { db } from "../../../src/lib/db";
import { writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hashPassword } from "../../../src/lib/password";

const RUN_ID = process.env.RUN_ID ?? `p3-${Date.now().toString(36)}`;
const FLASH_STOCK = Number(process.env.FLASH_STOCK ?? 3000);
const POOL = Math.min(80, Math.max(4, Number(process.env.POOL ?? 40)));

const store = await db.store.findUnique({ where: { slug: "bytebazaar" }, select: { id: true, slug: true } });
if (!store) throw new Error("bytebazaar store missing — run the staging seed first (bun prisma/seed.ts)");

const mk = async (tag: string, stock: number) => {
  const product = await db.product.create({
    data: {
      storeId: store.id,
      title: `[LT] P3 ${tag} ${RUN_ID}`,
      slug: `lt-p3-${tag}-${RUN_ID}`,
      description: "Part 3 load-test fixture (auto-cleaned)",
      status: "active",
      priceMinor: 1000,
    },
  });
  const variant = await db.productVariant.create({
    data: { productId: product.id, name: "std", stock, moq: 1, priceMinor: 1000, isActive: true },
  });
  return { productId: product.id, variantId: variant.id, priceMinor: 1000, stock };
};

const flash = await mk("flash", FLASH_STOCK);
const contended = await mk("contended", 500);

// ---------------------------------------------------------------------------
// Shopper session pool — real Session rows seeded DB-side (the login route's
// 10/min/IP anti-brute-force limit stays fully armed; load traffic never
// needs to authenticate over HTTP).
// ---------------------------------------------------------------------------
const sha256Hex = (raw: string) => createHash("sha256").update(raw).digest("hex");
const POOL_PASSWORD = "LtBuyer123!";
const sessions = [];
for (let i = 0; i < POOL; i++) {
  const email = `lt-${RUN_ID}-p${i}@lt.test`;
  let user = await db.shopperUser.findUnique({ where: { email } });
  if (!user) {
    user = await db.shopperUser.create({
      data: { email, passwordHash: hashPassword(POOL_PASSWORD), fullName: `LT P3 Pool ${i}`, status: "active" },
    });
  }
  const raw = randomBytes(32).toString("hex");
  await db.session.create({
    data: {
      token: sha256Hex(raw),
      userType: "shopper",
      userId: user.id,
      expiresAt: new Date(Date.now() + 7 * 24 * 3600 * 1000),
    },
  });
  sessions.push({ email, cookie: `sm_session=${raw}`, userId: user.id });
}

// Live catalogue rotation for realistic browse (public listing, page 1-3).
// Product has NO `store` relation on the prisma model (verified schema) —
// resolve store slugs via a separate map.
const liveProducts = await db.product.findMany({
  where: { status: "active" },
  select: { slug: true, storeId: true },
  take: 40,
});
const storeRows = await db.store.findMany({ select: { id: true, slug: true } });
const storeSlugById = new Map(storeRows.map((s) => [s.id, s.slug]));
const slugRotation = liveProducts
  .filter((p) => !p.slug.startsWith("lt-") && storeSlugById.has(p.storeId))
  .map((p) => `${storeSlugById.get(p.storeId)}|${p.slug}`);

const fixtures = {
  runId: RUN_ID,
  createdAt: new Date().toISOString(),
  storeSlug: store.slug,
  flash: { ...flash, initialStock: FLASH_STOCK },
  contended: { ...contended, initialStock: 500 },
  slugRotation,
  sessions,
  note: "[LT]-owned fixtures; cleanup ONLY via cleanup.ts (same RUN_ID)",
};
writeFileSync("tests/performance/fixtures/fixtures.json", JSON.stringify(fixtures, null, 2));
console.log(`[p3-fixtures] written tests/performance/fixtures/fixtures.json (runId=${RUN_ID}, flashStock=${FLASH_STOCK}, live slugs=${slugRotation.length}, sessionPool=${sessions.length})`);
process.exit(0);
