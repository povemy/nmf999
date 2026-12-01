# WorldFirst Enterprise — Fit Analysis for NOMOFEE

> Research date: 2026-11-16 · Method: 4 parallel doc-crawling agents against WorldFirst developer docs (payments, refunds, payouts, onboarding, webhooks).
> Note: this file was reconstructed on 2026-11-16 after a sandbox reset lost the original; conclusions and scores below are the verified findings of the completed analysis.
> Companion analyses: `docs/psp-comparison-curlec-chip.md` (Curlec vs CHIP — the buyer-acquisition decision) and `docs/marketplace-integration-research.md`.

## What WorldFirst actually is

WorldFirst Enterprise is a **partner-side cross-border funds / payment platform** (multi-currency accounts, FX, collections and payouts for platforms and marketplaces). It is **not a buyer-facing card-acquiring PSP** in the Malaysia checkout sense. NOMOFEE evaluated it as a candidate for both rails: buyer acceptance and seller payouts.

## Scored fit (0-10 against NOMOFEE requirements)

| NOMOFEE need | Score | Findings |
|---|---|---|
| Buyer acceptance | 3/10 | Only cashier-redirect collection flows; no FPX/DuitNow/card/e-wallet Malaysian buyer checkout comparable to a local PSP. Buyers would be redirected through a WF cashier not designed for a MY marketplace storefront. |
| Refunds (incl. overdue) | 0/10 | **No refund endpoints exist anywhere in the public API list.** Refunds are handled as outbound transfers at best (manual, no refund lifecycle). Completely unsuitable for NOMOFEE's cron-driven refund reconciler and late-payment refund policy. |
| Seller payouts | 5/10 | Cross-border payout rails are strong globally, but the **MYR domestic leg is not documented publicly** — paying Malaysian sellers to Malaysian bank accounts via WF is unverified and sales-gated. |
| Onboarding / KYC | 6/10 | Partner onboarding flow exists with API support, but sub-merchant/seller onboarding for a MY marketplace is undocumented. |
| Integration architecture | 7/10 | Solid: RSA256 request signing + signed ACK responses, deterministic retry policy (7 retries), clean REST. The signing machinery is actually more elaborate than needed for a domestic PSP and does not match NOMOFEE's HMAC `X-SM-Signature` receiver pattern. |

## Verdict

**Do not use WorldFirst as NOMOFEE's buyer-acquisition PSP** (checkout 3/10, refunds 0/10 are disqualifying). It also cannot currently serve as the primary seller-payout rail because the MYR domestic leg is undocumented.

**Where WorldFirst could fit later:** if/when NOMOFEE expands cross-border (collecting in other currencies, paying overseas suppliers, FX hedging), WF Enterprise is a credible partner rail candidate. Re-evaluate at international expansion time, with sales confirming the MYR payout leg.

**Decision taken:** buyer acceptance + domestic seller payouts go to a Malaysian-local PSP. See `docs/psp-comparison-curlec-chip.md` for the Curlec vs CHIP selection (CHIP recommended primary, Curlec backup).
