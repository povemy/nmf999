/**
 * ensure-preview-secrets.ts — PHASE 3/5 (master preview-stability task).
 * ----------------------------------------------------------------------------
 * The production-mode PREVIEW server runs the app's OWN boot guard
 * (src/instrumentation-node.ts → enforceProductionSecrets): production boot
 * is FATAL without the mandatory money/security secrets. The dev sandbox's
 * .env legitimately never carried them (dev only WARNS).
 *
 * This script provisions the missing keys INTO .env — idempotently, with
 * fresh random material each — so the preview server boots WITHOUT touching
 * (or weakening) the guard itself. It is the sandbox equivalent of the
 * deployment step "set them in the deployment environment (see .env.example)"
 * that the fatal error message itself prescribes.
 *
 * What it adds when missing:
 *   MFA_ENCRYPTION_KEY      — random 64-hex (AES key = sha256(value) per mfa.ts)
 *   IMPORT_TOKEN_ENC_KEY    — random 64-hex (hex accepted per secretbox.ts)
 *   ORDER_ACCESS_SECRET     — random 64-hex (HMAC key)
 *   EMAIL_OTP_SECRET        — random 64-hex (HMAC key)
 *   METRICS_TOKEN           — random 64-hex (X-Metrics-Token for /api/metrics;
 *                             Part 3 2026-12-16 handoff audit found the Part 1
 *                             provisioning LOST after a .env reset — both live
 *                             servers were fail-closed 503 METRICS_UNCONFIGURED.
 *                             Self-healing here so preview restarts always re-arm
 *                             observability; load-test telemetry depends on it.)
 *   EMAIL_PROVIDER=resend, RESEND_API_KEY=<sandbox dummy>, EMAIL_FROM=<sandbox>
 *                            — the ONLY production-accepted provider config
 *                              (mailpit is dev-only and rejected in production).
 *
 * SECURITY POSTURE (documented, deliberate):
 *   • The dummy Resend key means email-dependent flows (guest checkout OTP,
 *     shopper email verification) FAIL AT DELIVERY with an auth error instead
 *     of the dev server's clean 503-not-configured — equally unavailable, the
 *     fail-closed contract is intact, and no real email can ever leave the
 *     sandbox from an unverified sandbox sender with a dummy key.
 *   • A REAL deployment MUST replace every value this script wrote (the marker
 *     comment in .env names them) — the boot guard stays fully armed and will
 *     reject a real production boot using these sandbox values only if the
 *     operator leaves the dummy email block untouched (it WILL boot with
 *     dummy Resend creds; monitor your email metrics — documented limitation).
 *   • Existing keys are NEVER overwritten — only appended when absent.
 *   • Values are never printed or logged (key names only).
 *
 * Wire-in: called first by scripts/ensure-preview-stack.ts (so the stack is
 * self-healing after a sandbox .env reset — the supervisor's FATAL log names
 * exactly this recovery path).
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const ENV_PATH = join(PROJECT_ROOT, ".env");

const MARKER = "# --- preview-stack provisioning (scripts/ensure-preview-secrets.ts) — SANDBOX-ONLY values; a real deployment MUST replace this whole block ---";

function log(msg: string): void {
  console.log(`[ensure-preview-secrets] ${msg}`);
}

/** Keys this script owns when absent. Never overwrites an existing line. */
function envHas(text: string, key: string): boolean {
  return new RegExp(`^\\s*${key}\\s*=`, "m").test(text);
}

function main(): number {
  if (!existsSync(ENV_PATH)) {
    log("FATAL: .env does not exist — run `bun run scripts/ensure-env.ts` first.");
    return 1;
  }
  const current = readFileSync(ENV_PATH, "utf8");

  const additions: string[] = [];
  const addHex = (key: string) => {
    if (!envHas(current, key)) additions.push(`${key}=${randomBytes(32).toString("hex")}`);
  };

  addHex("MFA_ENCRYPTION_KEY");
  addHex("IMPORT_TOKEN_ENC_KEY");
  addHex("ORDER_ACCESS_SECRET");
  addHex("EMAIL_OTP_SECRET");
  // Part 3 observability re-arm (2026-12-16): /api/metrics telemetry token.
  // Fail-closed endpoint -> 503 without it; provisioned fresh when absent.
  addHex("METRICS_TOKEN");
  // GitHub Connection Manager (2026-12-15 — live degraded-check incident):
  // AES key for the PAT sealed in the DB (connectionKey() fails CLOSED in
  // NODE_ENV=production without it, which silently degraded Update Center
  // checks to token-less git fetches → "could not read Username"). NOTE
  // (sandbox reset): a fresh key makes the DB row's old cipher unreadable —
  // recover by re-saving the connection in System Update Center → GitHub
  // Connection (re-seals under the new key; the fetch-time auth hint in
  // lib/update-center/github.ts names this exact path).
  addHex("GITHUB_CONNECTION_ENC_KEY");

  // Email provider block — the only production-valid configuration (per
  // emailProviderProblem): resend + key + sender. Sandbox-dummy values.
  const emailBlock: Array<[string, string]> = [
    ["EMAIL_PROVIDER", "resend"],
    ["RESEND_API_KEY", "re_sandbox_preview_dummy_not_a_real_key"],
    ["EMAIL_FROM", "preview-sandbox@nomofee.invalid"],
  ];
  for (const [key, value] of emailBlock) {
    if (!envHas(current, key)) additions.push(`${key}=${value}`);
  }

  if (additions.length === 0) {
    log(".env already carries every production-mandatory key — nothing to do.");
    return 0;
  }

  const block = ["", MARKER, ...additions].join("\n") + "\n";
  appendFileSync(ENV_PATH, block);
  log(`provisioned ${additions.length} missing production-mandatory key(s): ${additions.map((a) => a.split("=")[0]).join(", ")} (sandbox values; see PREVIEW_MODE_DOCUMENTATION.md).`);
  return 0;
}

process.exit(main());
