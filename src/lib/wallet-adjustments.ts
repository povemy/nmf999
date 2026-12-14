// ============================================================================
// WALLET ADJUSTMENT VOCABULARY — shared by admin UI + every audited money path
// that posts a T6 adjustment (instant adjust, maker-checker approve, debt
// settlement verify). PURE module: no Prisma/server imports — safe for client
// components (the reason-code picker in the admin adjust dialog).
//
// Why (2026-12-14 wallet-adjustment gap review vs the Shopee reference):
// the ledger was append-only and audited, but an adjustment's link to its
// CASE (which order, which dispute, which ticket) lived only in free-text
// prose — unqueryable. These codes turn the audit trail into queryable
// evidence: LedgerTransaction.reasonCode + structured refType/refId.
// ============================================================================

/** Structured reason codes for admin-initiated wallet journals (T6 family).
 *  The admin UI requires an explicit choice; the API degrades a legacy
 *  omission to `other` so historical callers never break. */
export const WALLET_ADJUST_REASON_CODES = [
  "goodwill_credit",
  "clawback",
  "fee_correction",
  "debt_settlement",
  "payout_correction",
  "misapplied_refund",
  "fraud_recovery",
  "other",
] as const;
export type WalletAdjustReasonCode = (typeof WALLET_ADJUST_REASON_CODES)[number];

/** Human labels for pickers/tooltips (client-safe). */
export const WALLET_ADJUST_REASON_LABELS: Record<WalletAdjustReasonCode, string> = {
  goodwill_credit: "Goodwill credit (CS compensation)",
  clawback: "Clawback (recover overpaid funds)",
  fee_correction: "Fee correction (PSP/platform fee)",
  debt_settlement: "Debt settlement (seller top-up verified)",
  payout_correction: "Payout error correction",
  misapplied_refund: "Refund ledger correction",
  fraud_recovery: "Fraud recovery",
  other: "Other (see reason note)",
};

/** Structured reference types — the queryable "linked Order/Ticket ID". */
export const WALLET_ADJUST_REF_TYPES = ["order", "dispute", "return_request", "payout", "wallet"] as const;
export type WalletAdjustRefType = (typeof WALLET_ADJUST_REF_TYPES)[number];

export const WALLET_ADJUST_REF_LABELS: Record<WalletAdjustRefType, string> = {
  order: "Order",
  dispute: "Dispute case",
  return_request: "Return / exchange request",
  payout: "Payout",
  wallet: "Wallet (no case link)",
};

/** Reason-code parser: absent/invalid degrades to `other` (backward compat —
 *  pre-vocabulary callers and regression suites keep working; the UI always
 *  sends an explicit code). */
export function parseAdjustReasonCode(raw: unknown): WalletAdjustReasonCode {
  if (typeof raw !== "string" || raw.length === 0) return "other";
  return (WALLET_ADJUST_REASON_CODES as readonly string[]).includes(raw) ? (raw as WalletAdjustReasonCode) : "other";
}

export function isAdjustRefType(raw: unknown): raw is WalletAdjustRefType {
  return typeof raw === "string" && (WALLET_ADJUST_REF_TYPES as readonly string[]).includes(raw);
}

/** Per-adjustment hard cap — mirrors the API cap (RM 1,000,000.00). */
export const MAX_ADJUSTMENT_MINOR = 100_000_000;

/** Settings-registry key for the maker-checker threshold: adjustments at or
 *  above this amount (minor units) park as pending approval instead of
 *  posting immediately. Default RM 5,000.00. */
export const ADJUST_APPROVAL_THRESHOLD_KEY = "wallet.adjust_approval_threshold_minor";
export const ADJUST_APPROVAL_THRESHOLD_DEFAULT = 500_000;
