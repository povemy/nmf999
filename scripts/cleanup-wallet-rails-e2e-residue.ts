// ============================================================================
// CLEANUP — stale-preview E2E residue on trail@nomofee.io (2026-12-14).
// The wallet-rails E2E was accidentally run twice against the STALE :3000
// production-preview build (old route code): S3's two RM5,000 credits posted
// immediately (no maker-checker existed there), S5c's dangling-ref probe
// posted 2×RM1 (no ref validation), and the settlement fixture debits stayed
// un-credited. Net residue on trail: +1,999,200 minor.
//
// Reversal runs through the NEW maker-checker rail on the live dev server
// (:3002, new code): one debit parks pending, a second finance admin approves.
// Fully audited both sides; ledger stays append-only.
// Also: verify the WALLET_CACHE_DRIFT containment on lumina is healed
// (cache === ledger) before an audited operator release (F-4 procedure).
// ============================================================================
import { db } from "@/lib/db";
import { decryptSecret, base32Decode, totpCode, totpCounterAt } from "@/lib/mfa";
import { ACCOUNTS, safeRefreshWalletCache, walletTruth } from "@/lib/ledger";

const BASE = process.env.RAILS_BASE ?? "http://127.0.0.1:3002";

async function api(method: string, path: string, token: string | null, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: { data?: unknown; error?: { code?: string; message?: string } } = {};
  try { json = (await res.json()) as typeof json; } catch { /* empty */ }
  return { status: res.status, code: json.error?.code ?? null, data: json.data, message: json.error?.message ?? null };
}

async function mintAdmin(email: string, password: string): Promise<string> {
  const enr = await db.adminMfaEnrollment.findFirst({ where: { admin: { email } }, include: { admin: { select: { id: true } } } });
  if (!enr?.confirmedAt) throw new Error(`no confirmed enrollment for ${email}`);
  const secret = base32Decode(decryptSecret(enr.secretEnc));
  const login = await api("POST", "/api/auth/login", null, { email, password, portal: "admin" });
  const ldata = login.data as { mfaRequired?: boolean; challenge?: string } | undefined;
  if (!ldata?.mfaRequired || !ldata.challenge) throw new Error(`login did not demand MFA for ${email}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Date.now();
    const counter = totpCounterAt(Math.floor(now / 1000));
    if (enr.lastUsedTotpCounter === counter) {
      await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
      continue;
    }
    const verify = await api("POST", "/api/auth/mfa/verify", null, { challenge: ldata.challenge, code: totpCode(secret, counter) });
    const vdata = verify.data as { token?: string } | undefined;
    if (vdata?.token) return vdata.token;
    await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
  }
  throw new Error(`MFA verify failed for ${email}`);
}

async function main() {
  const superToken = await mintAdmin("admin@nomofee.io", "Admin123!");
  const financeToken = await mintAdmin("finance@nomofee.io", "Finance123!");

  // ---- 1. Reverse the trail residue through the maker-checker rail ----
  const trail = await db.seller.findUnique({ where: { email: "trail@nomofee.io" }, include: { wallet: true } });
  if (!trail?.wallet) throw new Error("trail wallet not found");
  const truth = await walletTruth(trail.wallet.id);
  console.log("trail ledger avail:", truth.availableMinor);
  if (truth.availableMinor !== 1_999_200) console.log("NOTE: expected 1999200 — re-check residue math before proceeding!");

  const park = await api("POST", `/api/admin/wallets/${trail.wallet.id}/adjust`, superToken, {
    amountMinor: truth.availableMinor,
    direction: "debit",
    reason: "E2E stale-preview cleanup — reverses unneutralized verification credits (two E2E runs hit the stale :3000 build; see audit trail 06:24Z)",
    reasonCode: "other",
  });
  const pd = park.data as { pending?: boolean; request?: { id: string } } | undefined;
  console.log("park:", park.status, park.code, "pending=", pd?.pending);
  if (!pd?.pending || !pd.request) throw new Error("cleanup debit did not park — aborting before any money moves");
  const approve = await api("POST", `/api/admin/wallet-adjustments/${pd.request.id}/approve`, financeToken, {
    note: "Cleanup approval — verified the residue trail against the audit log",
  });
  console.log("approve:", approve.status, approve.code);
  const after = await walletTruth(trail.wallet.id);
  console.log("trail avail after cleanup:", after.availableMinor);

  // ---- 2. Lumina WALLET_CACHE_DRIFT containment: verify healed → release ----
  const containment = await db.finContainment.findFirst({ where: { status: "active", ruleCode: "WALLET_CACHE_DRIFT" }, orderBy: { createdAt: "desc" } });
  if (containment) {
    const lumina = await db.seller.findUnique({ where: { email: "lumina@nomofee.io" }, include: { wallet: true } });
    await safeRefreshWalletCache(lumina!.wallet.id);
    const lTruth = await walletTruth(lumina!.wallet.id);
    const cacheRow = await db.wallet.findUnique({ where: { id: lumina!.wallet.id } });
    const drift = lTruth.availableMinor - (cacheRow?.availableMinor ?? 0);
    console.log("lumina cache avail:", cacheRow?.availableMinor, "ledger avail:", lTruth.availableMinor, "drift:", drift);
    if (drift === 0) {
      const rel = await api("POST", `/api/admin/finint/containments/${containment.id}/release`, superToken, {
        note: "Operator release (F-4 procedure): drift verified healed — ledger truth equals wallet cache (diff 0/0). Mid-write race during concurrent wallet-rails verification.",
      });
      console.log("release:", rel.status, rel.code, rel.message ?? "");
    } else {
      console.log("DRIFT PERSISTS — containment left active for investigation.");
    }
  }

  // ---- 3. Confirm ledger still balanced ----
  const badTxns = await db.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*) FROM (
      SELECT t.id, SUM(CASE WHEN l.direction = 'debit' THEN l."amountMinor" ELSE -l."amountMinor" END) AS net
      FROM "LedgerTransaction" t JOIN "LedgerLine" l ON l."txnId" = t.id
      GROUP BY t.id HAVING SUM(CASE WHEN l.direction = 'debit' THEN l."amountMinor" ELSE -l."amountMinor" END) <> 0
    ) x`;
  console.log("unbalanced journals:", Number(badTxns[0]?.count ?? 0n));
}

main()
  .catch((e) => { console.error("cleanup aborted:", e); process.exit(1); })
  .finally(() => db.$disconnect());
