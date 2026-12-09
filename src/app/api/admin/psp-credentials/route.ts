import { NextRequest } from "next/server";
import { handle, ok, ApiError, auditAdmin } from "@/lib/api";
import { requireAdmin, requireCap } from "@/lib/auth";
import { verifyPasswordAsync } from "@/lib/password";
import { db } from "@/lib/db";
import { readBody } from "@/app/api/admin/_helpers";
import { isPspCredentialEnvironment, pspCredentialProviderMeta } from "@/lib/psp-credential-fields";
import {
  deletePspCredential,
  listPspCredentialRows,
  pspVaultConfigured,
  stagePspCredential,
} from "@/lib/psp-credential-vault";
import type {
  PspCredentialsData,
  PspCredentialsDeleteData,
  PspCredentialsPutBody,
  PspCredentialsPutData,
} from "@/lib/types/api-contract";

// ============================================================================
// /api/admin/psp-credentials — the PSP ADAPTER CREDENTIAL VAULT (2026-12-12).
// ----------------------------------------------------------------------------
// The write surface behind Payment Gateway → Adapter Credentials: the
// superadmin keys a production PSP candidate's secrets straight into the
// platform (encrypted at rest, AES-256-GCM) instead of handing them to a
// developer or planting them in env files by hand. Values are validated
// against the field registry (lib/psp-credential-fields.ts), stored as a
// versioned envelope, and only ever returned MASKED.
//
// RBAC (two tiers, same posture as the rail settings):
//   • GET     — requireAdmin: every admin role sees STAGED STATUS + masks
//               (operational visibility, same tier as env-key presence on
//               the payment-gateway feed; still no secrets, no PII).
//   • PUT/DEL — requireCap("settings.manage") = superadmin, PLUS the
//               acting admin's PASSWORD re-verified server-side (scrypt,
//               timing-safe — the same gate as activity-logs purge), because
//               this writes LIVE PAYMENT SECRETS. Failed re-auth attempts
//               are audited with a constant delay (anti online-guessing).
//
// AUDIT: every stage/delete writes an AdminAuditLog row carrying field KEYS
// and masks only — values never enter the audit trail or the logs.
//
// HONESTY: staging credentials does NOT connect a provider. The adapter
// implementation (code) is the other half — see
// docs/psp-readiness/11-provider-integration-contract.md. Nothing in the
// payment flow reads this vault yet; readStagedPspCredentials() is the
// documented single read point for the future adapters.
// ============================================================================

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// GET /api/admin/psp-credentials — masked vault status for the console.
export const GET = handle(async () => {
  await requireAdmin();
  const payload: PspCredentialsData = {
    vaultConfigured: pspVaultConfigured(),
    rows: await listPspCredentialRows(),
  };
  return ok(payload);
});

/** Shared password re-verification for the two write verbs. Throws 401
 *  INVALID_PASSWORD (audited) on mismatch — mirrors the purge route gate. */
async function reverifyPassword(adminId: string, adminEmail: string, password: string): Promise<void> {
  if (!password) throw new ApiError(400, "VALIDATION", "Admin password is required to write PSP credentials.");
  const full = await db.adminUser.findUnique({ where: { id: adminId } });
  const passwordOk = !!full && full.isActive && (await verifyPasswordAsync(password, full.passwordHash));
  if (!passwordOk) {
    await sleep(400);
    await auditAdmin({
      adminId,
      adminEmail,
      action: "psp_credentials.write_denied",
      entityType: "psp_credential",
      entityId: null,
      before: null,
      after: { result: "denied_password" },
    });
    throw new ApiError(401, "INVALID_PASSWORD", "Incorrect admin password — nothing was saved.");
  }
}

// PUT /api/admin/psp-credentials — stage (upsert) one provider+environment set.
export const PUT = handle(async (req: NextRequest) => {
  const admin = await requireCap("settings.manage");

  // Fail-closed vault: refuse BEFORE asking for anything else when the
  // deploy-time encryption key is missing in production.
  if (!pspVaultConfigured()) {
    throw new ApiError(503, "PSP_VAULT_NOT_CONFIGURED", "PSP_VAULT_KEY is not set — staging PSP credentials is disabled on this deployment.");
  }

  const body = (await readBody(req)) as PspCredentialsPutBody & Record<string, unknown>;
  const provider = typeof body.provider === "string" ? body.provider : "";
  if (!provider || !pspCredentialProviderMeta(provider)) {
    throw new ApiError(400, "VALIDATION", "Unknown provider — only production candidates (stripe_my, curlec, ipay88) can stage credentials.");
  }
  if (!isPspCredentialEnvironment(body.environment)) {
    throw new ApiError(400, "VALIDATION", "environment must be 'sandbox' or 'live'.");
  }
  const credentials = body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
    ? (body.credentials as Record<string, unknown>)
    : null;
  if (!credentials) throw new ApiError(400, "VALIDATION", "credentials object is required.");

  await reverifyPassword(admin.id, admin.email, typeof body.password === "string" ? body.password : "");

  const before = await db.pspCredential.findUnique({
    where: { provider_environment: { provider, environment: body.environment } },
  });

  let row;
  try {
    row = await stagePspCredential({
      provider,
      environment: body.environment,
      values: credentials,
      label: typeof body.label === "string" ? body.label : null,
      admin: { id: admin.id, email: admin.email },
    });
  } catch (e) {
    throw new ApiError(400, "VALIDATION", e instanceof Error ? e.message : "Credential validation failed.");
  }

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "psp_credentials.stage",
    entityType: "psp_credential",
    entityId: `${provider}:${body.environment}`,
    // Keys + masks only — the audit trail never sees secret values.
    before: before ? { label: before.label, status: before.status, fieldMask: JSON.parse(before.fieldMaskJson) } : null,
    after: { label: row.label, status: row.status, fieldMask: row.masks },
  });

  const payload: PspCredentialsPutData = { row };
  return ok(payload);
});

// DELETE /api/admin/psp-credentials?provider=…&environment=…&password=… — withdraw a set.
export const DELETE = handle(async (req: NextRequest) => {
  const admin = await requireCap("settings.manage");
  const provider = req.nextUrl.searchParams.get("provider") ?? "";
  const environment = req.nextUrl.searchParams.get("environment") ?? "";
  if (!provider || !pspCredentialProviderMeta(provider)) {
    throw new ApiError(400, "VALIDATION", "Unknown provider.");
  }
  if (!isPspCredentialEnvironment(environment)) {
    throw new ApiError(400, "VALIDATION", "environment must be 'sandbox' or 'live'.");
  }

  await reverifyPassword(admin.id, admin.email, req.nextUrl.searchParams.get("password") ?? "");

  const removed = await deletePspCredential(provider, environment);

  await auditAdmin({
    adminId: admin.id,
    adminEmail: admin.email,
    action: "psp_credentials.delete",
    entityType: "psp_credential",
    entityId: `${provider}:${environment}`,
    before: removed ? { label: removed.label, status: removed.status, fieldMask: removed.masks } : null,
    after: { deleted: !!removed },
  });

  const payload: PspCredentialsDeleteData = { deleted: !!removed, row: removed };
  return ok(payload);
});
