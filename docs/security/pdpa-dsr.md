# PDPA Data-Subject Requests (G4.7) — export + erasure

Self-service PDPA (Malaysia Personal Data Protection Act 2010) tooling for
**shopper accounts**: §30-style data portability (export) and §32-style
erasure (delete-account) with business guards, plus an admin-visible request
log (SYS-07). Money is never touched.

## Endpoints

| Endpoint | Method | Auth | Purpose |
|---|---|---|---|
| `/api/me/export` | GET | shopper session | Data export as a file download |
| `/api/me/delete-account` | POST | shopper session + password re-auth + typed `confirm:"DELETE"` | Account erasure (guarded) |
| `/api/admin/pdpa-requests?page=&size=` | GET | admin, cap `logs.view` | Paged DSR compliance log (SYS-07) |

## What the export includes (and caps)

Profile (all ShopperUser fields except `passwordHash`), addresses, orders
(status + financials + customer PII + parsed shipping address + items),
reviews, wallet balances, vouchers, store follows, notifications, user
activity, membership rewards, chat threads + messages, and the **active
session count** (never tokens — session tokens are sha256-hashed at rest and
must not leave the DB).

Caps (payload bounds, newest-first): **notifications ≤ 200**, **user activity
≤ 500**, **chat messages ≤ 1000** across all threads. Orders/reviews/vouchers
are uncapped (the shopper's own bounded history). The body is the standard
`{data}` envelope delivered with
`Content-Disposition: attachment; filename="nomofee-data-export-<id>-<YYYYMMDD>.json"`
and `Cache-Control: no-store`. The `DataSubjectRequest` log row + metric are
best-effort: a logging failure never fails the download.

## Erasure — business guards (409 + actionable message + rejected DSR row)

| Guard code | Blocks when | Rationale |
|---|---|---|
| `ACTIVE_ORDERS` | any order not in `completed / cancelled / partially_refunded / refunded / closed` | an in-flight order (incl. `refunding` — money in motion) needs the buyer reachable; the buyer funnel's to-pay/ship/receive/rate set |
| `WALLET_NONZERO` | `balanceMinor`, `coinBalance` or `payLaterUsedMinor` > 0 | stored value / drawn credit must be spent or settled first, or money would vanish with the account |
| `PENDING_PAYOUT` | affiliate commissions pending/approved/available/held/in-flight, or a payout row `requested/processing` | the affiliate programme owes the person real money; finance must settle it first |

Password re-auth uses the same async scrypt verification as login
(`INVALID_CREDENTIALS`, 403 — the session is fine, the credential failed).

## Erasure strategy (decided from the schema, per request)

- **hard** — the shopper has no `AffiliateProfile`: the `ShopperUser` row is
  deleted inside one `$transaction`; `Address`, `Cart`, `ChatThread` (+`ChatMessage`
  via thread cascade), `Notification`, `PaymentGroup`, `UserActivity`,
  `UserVoucher`, `ShopperWallet`, `StoreFollow` cascade at DB level.
- **anonymized** — `AffiliateProfile.userId` is a **required FK with default
  Restrict**, so an affiliate's `ShopperUser` row cannot be deleted. The row
  stays as a scrubbed shell: `email → deleted-<rand>@users.invalid.nomofee`
  (reserved `.invalid` domain), `passwordHash → "$deleted$"` (the scrypt
  verifier requires the `s1:` prefix, so this can never match — verified
  non-throwing), `fullName → "Deleted user"`, `username → deleted-<rand>`,
  `phone`/`avatarUrl → null`; all cascade-class rows are deleted manually and
  the `AffiliateProfile` PII is scrubbed in place.

Both strategies: `MembershipReward` rows deleted (personal entitlements; plain
string, no FK), `EmailOtpChallenge` deleted, `ActivityLog` rows for the
shopper deleted, **every session revoked** (`Session.deleteMany`), orders and
reviews PII-scrubbed in place, and surviving rows are what financial-record
retention requires:

- `Order`: `customerName → "Deleted customer"`, `customerEmail → ""` (NOT NULL
  column — sentinel also fail-closes guest-order OTP), `customerPhone`,
  `customerNote`, `cartToken → null`, `shippingAddressJson → {"redacted":true}`,
  `shopperId → null`. Financials, `idemKey`, status, timestamps and history are
  untouched.
- `Review`: `customerName → "Deleted user"`, `shopperId → null`; title/body/reply
  survive (product content).
- `AffiliateProfile`: `displayName → "Deleted user"`, `bio`/`avatarUrl → null`;
  **`code`/`slug`/`payoutRef` survive** (financial identity, payout references).

## Why financial records survive anonymized (PDPA §32(3)-style exception)

Tax/commercial retention requires keeping the audit trail of what was bought,
paid, refunded and commissioned. **Ledger integrity is sacred**: `Order`,
`OrderItem`, `LedgerTxn`, `AffiliateCommission`, `AffiliateCommissionEntry`,
`AffiliatePayout`, `Refund`, `PaymentIntent`, `PaymentWebhookLog` rows are
NEVER deleted or rewritten by account deletion. Personal identifiers on those
rows are scrubbed/removed instead — the record stays money-complete and
person-free.

## DSR log (compliance record)

Every served export and every erasure attempt (completed or rejected) writes
a `DataSubjectRequest` row: `userType/userId/userLabel` (email at request
time — the row deliberately survives deletion, plain strings like
`ActivityLog`), `type` (`export|delete`), `status` (`completed|rejected`),
`strategy` (`hard|anonymized`), `reason` (rejection code), and `metaJson`
section/scrub/deletion counts. Admins view it in **System → Data Requests
(PDPA)** (SYS-07, cap `logs.view` — the same capability as the activity log:
a compliance/log view, no money capability); the list computes
`userDeleted` by set-diffing labels against live shopper emails (one grouped
query, no N+1).

## Scope (v1) and future work

**v1 covers shopper accounts only.** Seller accounts are entangled with a
live store, products, payouts and ledger identity — seller erasure is a
**support workflow** (operator-assisted, store handover/termination first)
and is future scope, as are admin accounts. `userType` on `DataSubjectRequest`
is already generalized for that. Also out of scope here (retention rules
already exist): `AnalyticsEvent` rows are pseudonymous ids purged by the
analytics retention sweep.

## Verification record

- [x] Throwaway shopper `pdpa-test-*@example.com` registered via
      `/api/auth/shopper/register`; export served with
      `Content-Disposition` + correct profile email.
- [x] Delete-account: wrong password → 403; `confirm != "DELETE"` → 400;
      correct → 200 `{deleted:true, strategy:"hard"}`.
- [x] Post-delete: dead cookie 401s, order scrubbed, chat threads 0, DSR rows
      present (export + delete completed).
- [x] `bun run typecheck` / `bun run lint` clean; dev.log free of new errors.
