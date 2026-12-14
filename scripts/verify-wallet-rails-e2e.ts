// ============================================================================
// WALLET-ADJUSTMENT RAILS — E2E verification (2026-12-14 gap hardening).
//
// Live HTTP against the running dev server; DB-truthed after every money
// step. Exercises all four proposals end-to-end:
//   P1 structured reasonCode + refType/refId stamped on the T6 journal
//   P2 maker-checker: threshold parking, SELF_APPROVAL block, second-admin
//      approve (posts inside the checker tx), reject, requester cancel
//   P3 Idempotency-Key replay protection on both paths (posted + pending)
//   P4 debt-settlement rail: negative-balance guard, case open, seller proof
//      submit, verify & credit (T6 debt_settlement), over-credit refusal
//
// Self-neutralizing by design: the fixture wallet (trail@nomofee.io) starts
// at its live balance and ends EXACTLY there — every credit has a matching
// debit, the settlement credit cancels the fixture debit. Audit rows and
// ledger journals remain (append-only — they are the evidence trail).
// ============================================================================
import { db } from "@/lib/db";
import { decryptSecret, base32Decode, totpCode, totpCounterAt } from "@/lib/mfa";

const BASE = process.env.RAILS_BASE ?? "http://127.0.0.1:3000";
let pass = 0;
let fail = 0;
const results: string[] = [];

function report(name: string, ok: boolean, detail: string) {
  if (ok) { pass++; results.push(`  PASS ${name} — ${detail}`); }
  else { fail++; results.push(`  FAIL ${name} — ${detail}`); }
}

async function api(method: string, path: string, token: string | null, body?: unknown, headers?: Record<string, string>) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(headers ?? {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let json: { data?: unknown; error?: { code?: string; message?: string } } = {};
  try { json = (await res.json()) as typeof json; } catch { /* empty */ }
  return { status: res.status, code: json.error?.code ?? null, data: json.data, message: json.error?.message ?? null };
}

/** Mint a full MFA-claimed admin session (login → TOTP verify). */
async function mintAdmin(email: string, password: string): Promise<string> {
  const enr = await db.adminMfaEnrollment.findFirst({
    where: { admin: { email } },
    include: { admin: { select: { id: true } } },
  });
  if (!enr?.confirmedAt) throw new Error(`no confirmed enrollment for ${email}`);
  const secret = base32Decode(decryptSecret(enr.secretEnc));
  const login = await api("POST", "/api/auth/login", null, { email, password, portal: "admin" });
  const ldata = login.data as { mfaRequired?: boolean; challenge?: string; token?: string } | undefined;
  if (!ldata?.mfaRequired || !ldata.challenge) throw new Error(`login did not demand MFA for ${email}: ${JSON.stringify(login).slice(0, 200)}`);
  // TOTP counters are CAS-consumed (replay guard): if this window's counter was
  // already used, wait for the next 30s window.
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = Date.now();
    const counter = totpCounterAt(Math.floor(now / 1000));
    if (enr.lastUsedTotpCounter === counter) {
      await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
      continue;
    }
    const code = totpCode(secret, counter);
    const verify = await api("POST", "/api/auth/mfa/verify", null, { challenge: ldata.challenge, code });
    const vdata = verify.data as { token?: string } | undefined;
    if (vdata?.token) return vdata.token;
    await new Promise((r) => setTimeout(r, 30_000 - (now % 30_000) + 500));
  }
  throw new Error(`MFA verify failed for ${email}`);
}

async function mintSeller(email: string, password: string): Promise<string> {
  const login = await api("POST", "/api/auth/login", null, { email, password, portal: "seller" });
  const data = login.data as { token?: string } | undefined;
  if (!data?.token) throw new Error(`seller login failed for ${email}: ${login.status}`);
  return data.token;
}

async function availOf(walletId: string): Promise<number> {
  const w = await db.wallet.findUnique({ where: { id: walletId }, select: { availableMinor: true } });
  return w?.availableMinor ?? Number.NaN;
}

async function main() {
  console.log(`wallet-rails E2E — ${new Date().toISOString()} — target ${BASE}`);

  const superToken = await mintAdmin("admin@nomofee.io", "Admin123!");
  const financeToken = await mintAdmin("finance@nomofee.io", "Finance123!");
  const trailSellerToken = await mintSeller("trail@nomofee.io", "Seller123!");

  const trail = await db.seller.findUnique({ where: { email: "trail@nomofee.io" }, include: { wallet: true } });
  if (!trail?.wallet) throw new Error("trail wallet not found");
  const W = trail.wallet.id;
  const startAvail = await availOf(W);
  const somePayout = await db.payout.findFirst({ select: { id: true } });
  const run = Date.now().toString(36);

  console.log(`\n=== S1 — small adjustment: structured fields + Idempotency-Key (single-step path) ===`);
  {
    const key = `e2e-s1-${run}`;
    const before = await availOf(W);
    const r1 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 100, direction: "credit", reason: "E2E rail verify", reasonCode: "fee_correction",
      ...(somePayout ? { refType: "payout", refId: somePayout.id } : {}),
    }, { "Idempotency-Key": key });
    const d1 = r1.data as { pending?: boolean; txnId?: string; reasonCode?: string; refType?: string | null } | undefined;
    report("S1a posted immediately (below threshold)", r1.status === 200 && d1?.txnId != null && d1.pending !== true, `status=${r1.status} txn=${d1?.txnId?.slice(0, 8)}`);
    report("S1b wallet +100 exactly", (await availOf(W)) === before + 100, `avail ${before}→${await availOf(W)}`);
    const txn = d1?.txnId ? await db.ledgerTransaction.findUnique({ where: { id: d1.txnId } }) : null;
    report("S1c journal carries structured reasonCode + case ref", txn?.reasonCode === "fee_correction" && (somePayout ? txn?.refType === "payout" && txn?.refId === somePayout.id : true),
      `reasonCode=${txn?.reasonCode} refType=${txn?.refType} refId=${txn?.refId?.slice(0, 8)}`);
    const mid = await availOf(W);
    const r2 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 100, direction: "credit", reason: "E2E rail verify", reasonCode: "fee_correction",
    }, { "Idempotency-Key": key });
    const d2 = r2.data as { txnId?: string } | undefined;
    report("S1d same-key replay → ORIGINAL txn, zero second effect", r2.status === 200 && d2?.txnId === d1?.txnId && (await availOf(W)) === mid, `txn equal=${d2?.txnId === d1?.txnId} avail unchanged=${(await availOf(W)) === mid}`);
    const n1 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, { amountMinor: 100, direction: "debit", reason: "E2E neutralize", reasonCode: "other" });
    report("S1e neutralized back to start", n1.status === 200 && (await availOf(W)) === before, `status=${n1.status} avail=${await availOf(W)} (start ${before})`);
  }

  console.log(`\n=== S2 — maker-checker: park above threshold, SELF_APPROVAL block, checker approves ===`);
  {
    const before = await availOf(W);
    const key = `e2e-s2-${run}`;
    const park = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 600_000, direction: "credit", reason: "E2E maker-checker", reasonCode: "clawback",
    }, { "Idempotency-Key": key });
    const pd = park.data as { pending?: boolean; request?: { id: string; status: string } } | undefined;
    report("S2a RM6000 parks pending (no money moved)", park.status === 200 && pd?.pending === true && (await availOf(W)) === before, `status=${park.status} pending=${pd?.pending} avail=${await availOf(W)}`);
    const reqId = pd?.request?.id;
    const replay = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 600_000, direction: "credit", reason: "E2E maker-checker", reasonCode: "clawback",
    }, { "Idempotency-Key": key });
    const rd = replay.data as { request?: { id: string } } | undefined;
    report("S2b pending-path replay → same request, no duplicate", replay.status === 200 && rd?.request?.id === reqId, `same id=${rd?.request?.id === reqId}`);
    const self = await api("POST", `/api/admin/wallet-adjustments/${reqId}/approve`, superToken, { note: "self approve attempt" });
    report("S2c requester CANNOT approve own request", self.status === 409 && self.code === "SELF_APPROVAL", `status=${self.status} code=${self.code}`);
    const rejectByRequester = await api("POST", `/api/admin/wallet-adjustments/${reqId}/reject`, superToken, { note: "requester reject attempt" });
    report("S2d requester CANNOT reject own request (use cancel)", rejectByRequester.status === 409 && rejectByRequester.code === "SELF_APPROVAL", `status=${rejectByRequester.status} code=${rejectByRequester.code}`);
    const approve = await api("POST", `/api/admin/wallet-adjustments/${reqId}/approve`, financeToken, { note: "verified vs dispute" });
    const ad = approve.data as { txnId?: string } | undefined;
    report("S2e SECOND admin approves → T6 posted, wallet +600000", approve.status === 200 && !!ad?.txnId && (await availOf(W)) === before + 600_000, `status=${approve.status} txn=${ad?.txnId?.slice(0, 8)} avail=${await availOf(W)}`);
    const txn = ad?.txnId ? await db.ledgerTransaction.findUnique({ where: { id: ad.txnId } }) : null;
    report("S2f checker-posted journal carries the request's reasonCode", txn?.reasonCode === "clawback", `reasonCode=${txn?.reasonCode}`);
    const dblApprove = await api("POST", `/api/admin/wallet-adjustments/${reqId}/approve`, financeToken, {});
    report("S2g double-approve refused (CAS)", dblApprove.status === 409 && dblApprove.code === "NOT_PENDING", `status=${dblApprove.status} code=${dblApprove.code}`);
    // Neutralize through the same rail: pending debit → finance approves.
    const park2 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 600_000, direction: "debit", reason: "E2E maker-checker neutralize", reasonCode: "other",
    });
    const pd2 = park2.data as { pending?: boolean; request?: { id: string } } | undefined;
    const ok2 = await api("POST", `/api/admin/wallet-adjustments/${pd2?.request?.id}/approve`, financeToken, { note: "neutralize" });
    report("S2h neutralized back to start via the same rail", ok2.status === 200 && (await availOf(W)) === before, `status=${ok2.status} avail=${await availOf(W)} (start ${before})`);
  }

  console.log(`\n=== S3 — reject + requester cancel (no money either way) ===`);
  {
    const before = await availOf(W);
    const p1 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, { amountMinor: 500_000, direction: "credit", reason: "E2E reject flow", reasonCode: "goodwill_credit" });
    const r1 = (p1.data as { request?: { id: string } })?.request;
    const rej = await api("POST", `/api/admin/wallet-adjustments/${r1?.id}/reject`, financeToken, { note: "duplicates an existing refund" });
    const rejD = rej.data as { status?: string } | undefined;
    report("S3a checker rejects with mandatory note", rej.status === 200 && rejD?.status === "rejected" && (await availOf(W)) === before, `status=${rej.status} state=${rejD?.status} avail unchanged=${(await availOf(W)) === before}`);
    const rejNoNote = await api("POST", `/api/admin/wallet-adjustments/${r1?.id}/reject`, financeToken, {});
    const p2 = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, { amountMinor: 500_000, direction: "credit", reason: "E2E cancel flow", reasonCode: "goodwill_credit" });
    const r2 = (p2.data as { request?: { id: string } })?.request;
    const rejReal = await api("POST", `/api/admin/wallet-adjustments/${r2?.id}/reject`, financeToken, {});
    report("S3b reject without note → 400", rejNoNote.status === 400 || rejReal.status === 400, `statuses=${rejNoNote.status}/${rejReal.status}`);
    const cancel = await api("POST", `/api/admin/wallet-adjustments/${r2?.id}/cancel`, superToken, {});
    const cD = cancel.data as { status?: string } | undefined;
    report("S3c requester cancels own pending request", cancel.status === 200 && cD?.status === "cancelled" && (await availOf(W)) === before, `status=${cancel.status} state=${cD?.status}`);
    const finCancel = await api("POST", `/api/admin/wallet-adjustments/${r1?.id}/cancel`, financeToken, {});
    // r1 already rejected — NOT_PENDING takes precedence over the ownership rule.
    report("S3d cancel guards hold (non-requester / non-pending refused)", finCancel.status === 409 || finCancel.status === 403, `status=${finCancel.status} code=${finCancel.code}`);
  }

  console.log(`\n=== S4 — debt-settlement rail (negative balance → proof → verified credit) ===`);
  {
    const before = await availOf(W);
    const noDebt = await api("POST", `/api/admin/wallets/${W}/settlement-request`, superToken, { note: "should refuse" });
    report("S4a settlement refuses on a non-negative wallet", noDebt.status === 409 && noDebt.code === "NO_DEBT", `status=${noDebt.status} code=${noDebt.code}`);
    const debit = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, {
      amountMinor: 500, direction: "debit", reason: "E2E settlement fixture", reasonCode: "fee_correction", allowNegative: true,
    });
    report("S4b fixture: deliberate debit (allowNegative) → −RM5.00", debit.status === 200 && (await availOf(W)) === before - 500, `status=${debit.status} avail=${await availOf(W)}`);
    const open = await api("POST", `/api/admin/wallets/${W}/settlement-request`, superToken, { note: "Transfer to MAYBANK 5123…" });
    const od = open.data as { id?: string; amountDueMinor?: number; status?: string } | undefined;
    report("S4c case opened, amountDue = |negative| snapshot", open.status === 200 && od?.amountDueMinor === 500 && od?.status === "open", `status=${open.status} due=${od?.amountDueMinor} state=${od?.status}`);
    const dup = await api("POST", `/api/admin/wallets/${W}/settlement-request`, superToken, {});
    report("S4d one ACTIVE case per wallet", dup.status === 409 && dup.code === "SETTLEMENT_EXISTS", `status=${dup.status} code=${dup.code}`);
    const list = await api("GET", "/api/admin/wallet-settlements?status=active", superToken);
    const ld = list.data as { items?: { id: string; seller?: { email?: string } }[] } | undefined;
    const listed = ld?.items?.find((i) => i.id === od?.id);
    report("S4e admin queue lists the case", list.status === 200 && !!listed, `status=${list.status} found=${!!listed}`);
    const sub = await api("POST", `/api/store/wallet/settlement/${od?.id}/submit`, trailSellerToken, { transferRef: "MAYBANK TT E2E-8842", note: "from Maybank 5123" });
    const sd = sub.data as { status?: string; transferRef?: string } | undefined;
    report("S4f seller submits transfer proof", sub.status === 200 && sd?.status === "submitted" && sd?.transferRef === "MAYBANK TT E2E-8842", `status=${sub.status} state=${sd?.status}`);
    const resub = await api("POST", `/api/store/wallet/settlement/${od?.id}/submit`, trailSellerToken, { transferRef: "SECOND-REF-9999" });
    report("S4g resubmit refused while awaiting verification", resub.status === 409 && resub.code === "NOT_OPEN", `status=${resub.status} code=${resub.code}`);
    const walletView = await api("GET", "/api/store/wallet", trailSellerToken);
    const wv = walletView.data as { settlement?: { id: string; status: string } } | undefined;
    report("S4h seller wallet payload carries the active case", walletView.status === 200 && wv?.settlement?.id === od?.id && wv?.settlement?.status === "submitted", `status=${walletView.status} case=${wv?.settlement?.status}`);
    const over = await api("POST", `/api/admin/wallet-settlements/${od?.id}/verify`, financeToken, { creditAmountMinor: 501 });
    report("S4i credit above amount-due refused", over.status === 400, `status=${over.status}`);
    const verify = await api("POST", `/api/admin/wallet-settlements/${od?.id}/verify`, financeToken, { note: "matched bank statement" });
    const vd = verify.data as { status?: string; txnId?: string; creditAmountMinor?: number } | undefined;
    report("S4j verify & credit → T6 posted, wallet back to start", verify.status === 200 && vd?.status === "credited" && (await availOf(W)) === before, `status=${verify.status} avail=${await availOf(W)} (start ${before})`);
    const stxn = vd?.txnId ? await db.ledgerTransaction.findUnique({ where: { id: vd.txnId } }) : null;
    report("S4k settlement journal is a debt_settlement T6", stxn?.reasonCode === "debt_settlement" && stxn?.txnType === "admin_adjustment", `reasonCode=${stxn?.reasonCode} type=${stxn?.txnType}`);
    const notes = await db.notificationLog.count({ where: { event: { in: ["wallet.settlement_opened", "wallet.settlement_credited"] }, recipient: "trail@nomofee.io" } });
    report("S4l seller notified (open + credited)", notes >= 2, `rows=${notes}`);
    const after = await availOf(W);
    report("S4m fully self-neutralized", after === startAvail, `start=${startAvail} end=${after}`);
  }

  console.log(`\n=== S5 — guards ===`);
  {
    const unauth = await api("GET", "/api/admin/wallet-adjustments", null);
    report("S5a unauthenticated queue read → 401", unauth.status === 401, `status=${unauth.status}`);
    const ghost = await api("POST", "/api/admin/wallet-settlements/nonexistent/verify", superToken, {});
    report("S5b unknown settlement → 404", ghost.status === 404, `status=${ghost.status}`);
    const badRef = await api("POST", `/api/admin/wallets/${W}/adjust`, superToken, { amountMinor: 100, direction: "credit", reason: "x", reasonCode: "other", refType: "order", refId: "no-such-order" });
    report("S5c dangling case reference refused", badRef.status === 400, `status=${badRef.status}`);
    const queue = await api("GET", "/api/admin/wallet-adjustments?status=all", superToken);
    const qd = queue.data as { items?: { status: string }[] } | undefined;
    report("S5d history queue reflects the run's decisions", queue.status === 200 && (qd?.items?.length ?? 0) >= 4, `status=${queue.status} rows=${qd?.items?.length}`);
  }

  // New containments created by watchdog scans during the transient negative
  // window would be an honest finding (F-4 class) — surface them for the
  // operator rather than silently leaving them.
  const newContainments = await db.finContainment.findMany({
    where: { createdAt: { gte: new Date(Date.now() - 30 * 60_000) } },
    select: { id: true, scopeType: true, ruleCode: true, status: true },
  });
  if (newContainments.length > 0) console.log(`\nNOTE: ${newContainments.length} containment(s) created in the last 30 min (review): ${JSON.stringify(newContainments)}`);

  console.log(`\n${results.join("\n")}`);
  console.log(`\nWALLET-RAILS E2E RESULT: ${pass} passed, ${fail} failed`);
  if (fail > 0) process.exit(1);
}

main()
  .catch((e) => { console.error("E2E aborted:", e); process.exit(1); })
  .finally(() => db.$disconnect());
