// ============================================================================
// PSP CREDENTIAL FIELD SCHEMAS — client-safe, pure data (2026-12-12)
// ----------------------------------------------------------------------------
// The Payment Gateway → Adapter Credentials tab renders its forms from THIS
// registry: per production PSP candidate, which fields the operator must key
// in, which are secrets, and a plain-language hint of where the PSP issues
// them. Importing this module from a client component pulls in NO server
// code — same convention as lib/settings-registry.ts and lib/admin-caps.ts.
//
// HONESTY RULE (mirrors the settings registry): field sets are the STAGING
// surface only. Per docs/psp-readiness/11-provider-integration-contract.md,
// exact request/response shapes are "TO BE MAPPED FROM CHOSEN PROVIDER'S
// OFFICIAL DOCUMENTATION" — when a real adapter is implemented its field
// list is revisited against the provider's live API docs and this registry
// is the single place to update. Extra/unknown fields submitted by the
// operator are dropped server-side (no free-form secret blobs).
// ============================================================================

export type PspCredentialFieldKind = "secret" | "text";

export type PspCredentialField = {
  /** Stable field key — the JSON key inside the encrypted envelope. */
  key: string;
  label: string;
  kind: PspCredentialFieldKind;
  required: boolean;
  placeholder?: string;
  /** Where this comes from / what it identifies, in plain language. */
  help: string;
};

export type PspCredentialProviderMeta = {
  /** PSP_PROVIDERS / PSP_SPLIT_CANDIDATES candidate id. */
  id: "stripe_my" | "curlec" | "ipay88";
  label: string;
  /** One-line split capability note (aligned with PSP_SPLIT_CANDIDATES). */
  note: string;
  /** What to request from the PSP when signing, so the keys arrive. */
  onboarding: string;
  fields: PspCredentialField[];
};

export const PSP_CREDENTIAL_ENVIRONMENTS = [
  { value: "sandbox", label: "Sandbox (test keys)" },
  { value: "live", label: "Live (production keys)" },
] as const;

export type PspCredentialEnvironment = (typeof PSP_CREDENTIAL_ENVIRONMENTS)[number]["value"];

/**
 * The staged-credential field registry per production candidate. The sandbox
 * mock provider is deliberately ABSENT — it has no credentials by design
 * (env-gated sandbox rails, nothing to stage).
 */
export const PSP_CREDENTIAL_PROVIDERS: PspCredentialProviderMeta[] = [
  {
    id: "stripe_my",
    label: "Stripe Malaysia + Connect",
    note: "Destination charges; commission via application_fee deducted at payment time",
    onboarding:
      "Sign up at stripe.com (MY entity), activate the account, then create a Connect platform: Developers → API keys for the secret/publishable pair, and Developers → Webhooks → add an endpoint for this platform to obtain the signing secret.",
    fields: [
      {
        key: "secret_key",
        label: "Secret key",
        kind: "secret",
        required: true,
        placeholder: "sk_test_… / sk_live_…",
        help: "The platform's API secret key (Developers → API keys). Test keys start with sk_test_, live keys with sk_live_.",
      },
      {
        key: "publishable_key",
        label: "Publishable key",
        kind: "text",
        required: true,
        placeholder: "pk_test_… / pk_live_…",
        help: "The public key checkout uses to tokenize payment details (pk_test_… / pk_live_…). Not secret, but staged with the set for traceability.",
      },
      {
        key: "webhook_secret",
        label: "Webhook signing secret",
        kind: "secret",
        required: true,
        placeholder: "whsec_…",
        help: "Signing secret of the webhook endpoint you registered for this platform (whsec_…) — verifies every inbound Stripe event.",
      },
      {
        key: "connect_account_id",
        label: "Connect account id (optional)",
        kind: "text",
        required: false,
        placeholder: "acct_…",
        help: "Your platform's Connect account id (acct_…) when using destination charges for marketplace splits.",
      },
    ],
  },
  {
    id: "curlec",
    label: "Curlec Marketplace",
    note: "Strong FPX / DuitNow coverage; marketplace routing with split settlements",
    onboarding:
      "Onboard with Curlec (curlec.com) and request API access for the marketplace product — they issue a merchant id plus API key/secret per environment during integration setup.",
    fields: [
      {
        key: "merchant_id",
        label: "Merchant ID",
        kind: "text",
        required: true,
        placeholder: "e.g. M00001",
        help: "The merchant identifier Curlec assigns to your account (shown in the Curlec merchant portal / onboarding email).",
      },
      {
        key: "api_key",
        label: "API key",
        kind: "secret",
        required: true,
        placeholder: "issued by Curlec",
        help: "The public-ish API key from Curlec integration setup — identifies the integration on every request.",
      },
      {
        key: "api_secret",
        label: "API secret",
        kind: "secret",
        required: true,
        placeholder: "issued by Curlec",
        help: "The paired secret used to sign requests (HMAC) — treat like a password, Curlec shows it once.",
      },
      {
        key: "webhook_secret",
        label: "Webhook token/secret (optional)",
        kind: "secret",
        required: false,
        placeholder: "issued by Curlec",
        help: "Token Curlec uses to sign callback notifications, if configured for your integration.",
      },
    ],
  },
  {
    id: "ipay88",
    label: "iPay88 Marketplace",
    note: "Largest local method coverage (FPX, e-wallets, cards)",
    onboarding:
      "Register with iPay88 (ipay88.com) for the marketplace product — they issue a Merchant Code + Merchant Key pair per environment, and enable the backend response URL during integration testing.",
    fields: [
      {
        key: "merchant_code",
        label: "Merchant Code",
        kind: "text",
        required: true,
        placeholder: "e.g. M12345",
        help: "The merchant code iPay88 assigns (included in every payment request you submit).",
      },
      {
        key: "merchant_key",
        label: "Merchant Key",
        kind: "secret",
        required: true,
        placeholder: "issued by iPay88",
        help: "The secret key paired with the merchant code — used to compute the request signature (shown in the iPay88 merchant portal).",
      },
      {
        key: "backend_password",
        label: "Backend response password (optional)",
        kind: "secret",
        required: false,
        placeholder: "if configured with iPay88",
        help: "Password iPay88 appends to backend (server-to-server) responses when your integration uses one.",
      },
    ],
  },
];

export function pspCredentialProviderMeta(id: string): PspCredentialProviderMeta | null {
  return PSP_CREDENTIAL_PROVIDERS.find((p) => p.id === id) ?? null;
}

/** Valid environment values (guards the API body). */
export function isPspCredentialEnvironment(v: unknown): v is PspCredentialEnvironment {
  return v === "sandbox" || v === "live";
}
