// ============================================================================
// src/lib/__tests__/bunny-storage.test.ts — PHASE 2A test suite (2026-12-20).
// ----------------------------------------------------------------------------
// bun:test (repo convention — see media-registry.test.ts). The Bunny.net
// Storage API / CDN endpoints are 100% MOCKED (never a real credential, never
// a real network request) — global fetch is swapped for a scripted recorder.
// DB-backed assertions (C) use STRICTLY namespaced test data
// ("uploads/mediatest-bunny/**" storage keys, provider "bunny") with full
// cleanup in afterAll, exactly like the Phase 1 suite.
//
// Coverage (spec §11 matrix):
//   A. Driver        — context resolution (fixed region table, missing-var
//                      NAMES, https-only CDN base), PUT shape (AccessKey /
//                      Content-Type / uppercase Checksum / binary body),
//                      201 + 200 success, HTTP failure surfacing, network
//                      redaction (error NAME only), no credential leak into
//                      any error string.
//   B. Selection     — resolveStorageMode: "bunny" passes through, garbage
//                      degrades to "local"; seam path guards run BEFORE any
//                      request reaches Bunny.
//   C. Registry      — putUpload through the STORAGE_MODE=bunny seam (mocked
//                      PUT → canonical key + Pull Zone URL) and the FULL
//                      putUploadAndRegister success path: MediaAsset row with
//                      provider "bunny", key, bytes, MIME, SHA-256, source,
//                      owner; a retried registration NEVER duplicates the row.
//   D. Provider test — testBunnyProvider staged verification with mocked
//                      Bunny endpoints: CONFIG_MISSING / AUTH_FAILED (401) /
//                      read-only OK / full write+retrieve+CDN+delete →
//                      OK_CDN_VERIFIED / CDN failure → CDN_UNVERIFIED /
//                      upload failure → WRITE_FAILED; stage-detail redaction.
//   E. env-schema    — STORAGE_MODE=bunny boot validation: missing vars are
//                      named, valid full config passes, bad region / bad CDN
//                      URL are flagged, bunny vars are NOT demanded while
//                      another provider is active.
//
// Run: bun test src/lib/__tests__/bunny-storage.test.ts
// ============================================================================
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

/* ------------------------------------------------------------- test constants */

const FAKE_ZONE = "test-zone";
const FAKE_PASSWORD = "test-zone-password"; // fake — never a real credential
const FAKE_REGION = "sg";
const FAKE_CDN = "https://test.b-cdn.net";
const STORAGE_HOST = "sg.storage.bunnycdn.com";
const ZONE_ROOT_URL = `https://${STORAGE_HOST}/${FAKE_ZONE}/`;
const TEST_SUBDIR = "mediatest-bunny"; // seam-safe (starts alphanumeric)

// CI GUARD (2026-12-24): sections B-seam + C need the storage seam to have
// resolved STORAGE_MODE=bunny in THIS process, and C is DB-backed. GitHub
// Actions runs the whole dir in ONE bun process with a dummy
// SUPABASE_DATABASE_URL — another suite (e.g. phase2b-storage-objects'
// media/migration import) resolves the seam "local" first, so these
// sections are order-dependent there (and CI has no DB). They stay fully
// active in the documented per-file run:
//   bun test src/lib/__tests__/bunny-storage.test.ts
// Sections A / D / E are pure unit tests and keep running everywhere.
const IN_CI = process.env.CI === "true";

/** 1×1 transparent PNG (same fixture as media-registry.test.ts). */
const PNG_1x1 = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64"
  )
);

/* --------------------------------------------------------- fetch mock plumbing */

type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  hasBinaryBody: boolean;
};

let recorded: RecordedRequest[] = [];
let responder: ((r: RecordedRequest) => Response | Promise<Response>) | null = null;
let realFetch: typeof globalThis.fetch | null = null;
/** URLs whose DELETE was already observed (the post-delete verification GET
 *  must 404 while earlier GETs of the same URL returned 200). */
const deletedProbeUrls = new Set<string>();

function headersToRecord(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  const h = init?.headers;
  if (h == null) return out;
  if (h instanceof Headers) {
    h.forEach((v, k) => {
      out[k] = v;
    });
    return out;
  }
  if (Array.isArray(h)) {
    for (const [k, v] of h as [string, string][]) out[k] = v;
    return out;
  }
  for (const [k, v] of Object.entries(h as Record<string, string>)) out[k] = v;
  return out;
}

function install(scripted: (r: RecordedRequest) => Response | Promise<Response>) {
  recorded = [];
  deletedProbeUrls.clear();
  responder = scripted;
}

beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const req: RecordedRequest = {
      url,
      method: init?.method ?? "GET",
      headers: headersToRecord(init),
      hasBinaryBody: init?.body != null,
    };
    recorded.push(req);
    if (!responder) throw new Error("unexpected fetch during test (no responder installed)");
    if (req.method === "DELETE") deletedProbeUrls.add(req.url);
    return responder(req);
  }) as typeof globalThis.fetch;
});

afterAll(() => {
  if (realFetch) globalThis.fetch = realFetch;
});

/* ------------------------------------------------------- module handles + env */

let uploadsTempDir: string;
let bunny: typeof import("../storage/bunny");
let storage: typeof import("../storage/index");
let service: typeof import("../media/service");
let registry: typeof import("../media/registry");
let providerTest: typeof import("../media/provider-test");
let envSchema: typeof import("../config/env-schema");
let db: (typeof import("../db"))["db"];

const createdAssetIds: string[] = [];

function setFullBunnyEnv(): void {
  process.env.BUNNY_STORAGE_ZONE = FAKE_ZONE;
  process.env.BUNNY_STORAGE_PASSWORD = FAKE_PASSWORD;
  process.env.BUNNY_STORAGE_REGION = FAKE_REGION;
  process.env.BUNNY_CDN_BASE_URL = FAKE_CDN;
}

function clearBunnyEnv(): void {
  delete process.env.BUNNY_STORAGE_ZONE;
  delete process.env.BUNNY_STORAGE_PASSWORD;
  delete process.env.BUNNY_STORAGE_REGION;
  delete process.env.BUNNY_CDN_BASE_URL;
}

beforeAll(async () => {
  uploadsTempDir = await mkdtemp(path.join(tmpdir(), "bunny-storage-test-"));
  // Env BEFORE the storage-dependent modules are imported (the seam resolves
  // STORAGE_MODE once per process; the driver caches its context).
  process.env.UPLOADS_DIR = uploadsTempDir;
  process.env.STORAGE_MODE = "bunny";
  setFullBunnyEnv();

  bunny = await import("../storage/bunny");
  storage = await import("../storage/index");
  service = await import("../media/service");
  registry = await import("../media/registry");
  providerTest = await import("../media/provider-test");
  envSchema = await import("../config/env-schema");
  if (!IN_CI) db = (await import("../db")).db; // lazy Prisma import: no DB client in CI
});

afterAll(async () => {
  if (db) {
    // Children FIRST (FK is Restrict): putUploadAndRegister assets may have
    // processing jobs / variants attached — deleting the asset row before
    // them trips P2003 MediaProcessingJob_mediaAssetId_fkey.
    await db.mediaProcessingJob.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } });
    await db.mediaAssetVariant.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } });
    await db.mediaAsset.deleteMany({ where: { id: { in: createdAssetIds } } });
    await db.$disconnect();
  }
  if (uploadsTempDir) await rm(uploadsTempDir, { recursive: true, force: true });
  clearBunnyEnv();
  delete process.env.STORAGE_MODE;
});

/* ====================================================================== A */

describe("A. bunny driver (mocked Storage API)", () => {
  test("bunnyRegionCode: only fixed-table codes resolve; anything else is null", () => {
    expect(bunny.bunnyRegionCode("SG")).toBe("sg");
    expect(bunny.bunnyRegionCode("de")).toBe("de");
    expect(bunny.bunnyRegionCode("xx")).toBeNull();
    expect(bunny.bunnyRegionCode(undefined)).toBeNull();
    expect(bunny.BUNNY_REGIONS).toContain("syd");
  });

  test("context: missing vars are reported by NAME, never by value", () => {
    const saved = process.env.BUNNY_STORAGE_PASSWORD;
    delete process.env.BUNNY_STORAGE_PASSWORD;
    bunny.__resetBunnyContextForTests();
    try {
      expect(() => bunny.bunnyContext()).toThrow(/BUNNY_STORAGE_PASSWORD/);
    } finally {
      if (saved !== undefined) process.env.BUNNY_STORAGE_PASSWORD = saved;
      bunny.__resetBunnyContextForTests();
    }
  });

  test("context: unsupported region codes are rejected (fixed host table)", () => {
    const saved = process.env.BUNNY_STORAGE_REGION;
    process.env.BUNNY_STORAGE_REGION = "moon";
    bunny.__resetBunnyContextForTests();
    try {
      expect(() => bunny.bunnyContext()).toThrow(/not a supported region code/);
    } finally {
      process.env.BUNNY_STORAGE_REGION = saved ?? FAKE_REGION;
      bunny.__resetBunnyContextForTests();
    }
  });

  test("context: BUNNY_CDN_BASE_URL must be an absolute https origin", () => {
    const saved = process.env.BUNNY_CDN_BASE_URL;
    process.env.BUNNY_CDN_BASE_URL = "http://insecure.example";
    bunny.__resetBunnyContextForTests();
    try {
      expect(() => bunny.bunnyContext()).toThrow(/https/);
    } finally {
      process.env.BUNNY_CDN_BASE_URL = saved ?? FAKE_CDN;
      bunny.__resetBunnyContextForTests();
    }
  });

  test("context: resolved endpoint comes from the region→host table, not config", () => {
    bunny.__resetBunnyContextForTests();
    const ctx = bunny.bunnyContext();
    expect(ctx.endpoint).toBe(`https://${STORAGE_HOST}`);
    expect(ctx.zone).toBe(FAKE_ZONE);
    expect(ctx.cdnBase).toBe(FAKE_CDN);
  });

  test("putUploadBunny: PUT carries AccessKey, real Content-Type, uppercase Checksum, binary body", async () => {
    install(() => new Response(null, { status: 201 }));
    const result = await bunny.putUploadBunny("campaigns", "asset-1.png", PNG_1x1, "image/png");

    expect(recorded).toHaveLength(1);
    const req = recorded[0];
    expect(req.url).toBe(`https://${STORAGE_HOST}/${FAKE_ZONE}/uploads/campaigns/asset-1.png`);
    expect(req.method).toBe("PUT");
    expect(req.headers["AccessKey"]).toBe(FAKE_PASSWORD);
    expect(req.headers["Content-Type"]).toBe("image/png");
    const expectedChecksum = createHash("sha256").update(PNG_1x1).digest("hex").toUpperCase();
    expect(req.headers["Checksum"]).toBe(expectedChecksum);
    expect(req.hasBinaryBody).toBe(true);

    // THE stored result: canonical key + Pull Zone URL (never the Storage API
    // endpoint, never a password).
    expect(result.key).toBe("uploads/campaigns/asset-1.png");
    expect(result.url).toBe(`${FAKE_CDN}/uploads/campaigns/asset-1.png`);
    expect(result.url).not.toContain(FAKE_PASSWORD);
    expect(result.url).not.toContain(STORAGE_HOST);
    expect(result.bytes).toBe(PNG_1x1.byteLength);
  });

  test("putUploadBunny: HTTP 200 is accepted as success too (201 is documented)", async () => {
    install(() => new Response(null, { status: 200 }));
    const result = await bunny.putUploadBunny("campaigns", "asset-2.png", PNG_1x1, "image/png");
    expect(result.key).toBe("uploads/campaigns/asset-2.png");
    expect(result.url).toBe(`${FAKE_CDN}/uploads/campaigns/asset-2.png`);
  });

  test("putUploadBunny: HTTP 401 surfaces as a loud error without the password", async () => {
    install(() => new Response("Unauthorized", { status: 401 }));
    let message = "";
    try {
      await bunny.putUploadBunny("campaigns", "asset-3.png", PNG_1x1, "image/png");
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("HTTP 401");
    expect(message).not.toContain(FAKE_PASSWORD);
  });

  test("putUploadBunny: network failures are redacted to the error NAME", async () => {
    install(() => {
      throw new TypeError("fetch failed while connecting to https://secret-endpoint.example/with?query=1");
    });
    let error: unknown;
    try {
      await bunny.putUploadBunny("campaigns", "asset-4.png", PNG_1x1, "image/png");
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain("TypeError");
    expect(message).not.toContain("secret-endpoint.example");
    expect(message).not.toContain("fetch failed while connecting");
  });
});

/* ====================================================================== B */

describe("B. storage-mode selection", () => {
  test("resolveStorageMode passes known drivers through and degrades anything else to local", () => {
    expect(storage.resolveStorageMode("bunny")).toBe("bunny");
    expect(storage.resolveStorageMode("r2")).toBe("r2");
    expect(storage.resolveStorageMode("local")).toBe("local");
    expect(storage.resolveStorageMode("BUNNY")).toBe("bunny"); // case-insensitive
    expect(storage.resolveStorageMode("garbage")).toBe("local");
    expect(storage.resolveStorageMode(undefined)).toBe("local");
  });

  test.skipIf(IN_CI)("the seam was imported under STORAGE_MODE=bunny (active driver)", () => {
    expect(storage.storageMode).toBe("bunny");
  });

  test("putUpload guards paths BEFORE any byte moves (no request reaches Bunny)", async () => {
    install(() => new Response(null, { status: 201 }));
    await expect(storage.putUpload("campaigns", "../escape.png", PNG_1x1, { contentType: "image/png" })).rejects.toThrow(
      /unsafe filename/
    );
    await expect(storage.putUpload("../up", "file.png", PNG_1x1, { contentType: "image/png" })).rejects.toThrow(/unsafe subDir/);
    expect(recorded).toHaveLength(0); // traversal never produced a request
  });
});

/* ====================================================================== C */

describe.skipIf(IN_CI)("C. registry integration through the STORAGE_MODE=bunny seam (spec §6)", () => {
  test("putUpload returns the canonical key + Pull Zone URL", async () => {
    install(() => new Response(null, { status: 201 }));
    const stored = await storage.putUpload(TEST_SUBDIR, "seam-1.png", PNG_1x1, { contentType: "image/png" });
    expect(stored.key).toBe(`uploads/${TEST_SUBDIR}/seam-1.png`);
    expect(stored.url).toBe(`${FAKE_CDN}/uploads/${TEST_SUBDIR}/seam-1.png`);
    expect(stored.bytes).toBe(PNG_1x1.byteLength);
    // The single request went to the zone endpoint with the object key.
    expect(recorded).toHaveLength(1);
    expect(recorded[0].url).toBe(`https://${STORAGE_HOST}/${FAKE_ZONE}/uploads/${TEST_SUBDIR}/seam-1.png`);
  });

  test("putUploadAndRegister: full success path registers a bunny MediaAsset (spec §6)", async () => {
    install((r) => (r.method === "PUT" ? new Response(null, { status: 201 }) : new Response("[]", { status: 200 })));
    const { stored, registered, registrationError, assetId } = await service.putUploadAndRegister({
      subDir: TEST_SUBDIR,
      filename: "seam-2.png",
      bytes: PNG_1x1,
      contentType: "image/png",
      source: "campaign_upload",
      originalFilename: "banner.png",
      uploadedByAdminId: "admin-test",
      ownerType: "campaign",
      ownerId: null,
    });
    expect(registered).toBe(true);
    expect(registrationError).toBeNull();
    expect(typeof assetId).toBe("string");
    expect(stored.url).toBe(`${FAKE_CDN}/uploads/${TEST_SUBDIR}/seam-2.png`);

    const asset = await db.mediaAsset.findUnique({ where: { id: assetId as string } });
    expect(asset).not.toBeNull();
    createdAssetIds.push((asset as { id: string }).id);

    expect(asset?.storageProvider).toBe("bunny");
    expect(asset?.storageKey).toBe(`uploads/${TEST_SUBDIR}/seam-2.png`);
    expect(asset?.publicUrl).toBe(`${FAKE_CDN}/uploads/${TEST_SUBDIR}/seam-2.png`);
    expect(Number(asset?.byteSize)).toBe(PNG_1x1.byteLength);
    expect(asset?.mimeType).toBe("image/png");
    expect(asset?.checksumSha256).toBe(createHash("sha256").update(PNG_1x1).digest("hex"));
    expect(asset?.source).toBe("campaign_upload");
    expect(asset?.ownerType).toBe("campaign");
    expect(asset?.uploadedByAdminId).toBe("admin-test");
    expect(asset?.status).toBe("active");
  });

  test("a retried registration refreshes metadata — NEVER duplicates the row", async () => {
    install(() => new Response(null, { status: 201 }));
    const first = await service.putUploadAndRegister({
      subDir: TEST_SUBDIR,
      filename: "seam-3.png",
      bytes: PNG_1x1,
      contentType: "image/png",
      source: "campaign_upload",
    });
    expect(first.registered).toBe(true);
    createdAssetIds.push(first.assetId as string);

    // The retry path for the SAME provider+key (idempotent read-then-write).
    const again = await registry.registerAsset({
      storageProvider: "bunny",
      storageKey: `uploads/${TEST_SUBDIR}/seam-3.png`,
      publicUrl: `${FAKE_CDN}/uploads/${TEST_SUBDIR}/seam-3.png`,
      mimeType: "image/png",
      byteSize: PNG_1x1.byteLength,
      source: "campaign_upload",
    });
    expect(again.id).toBe(first.assetId as string); // updated in place, not duplicated

    const count = await db.mediaAsset.count({
      where: { storageProvider: "bunny", storageKey: `uploads/${TEST_SUBDIR}/seam-3.png` },
    });
    expect(count).toBe(1);
  });

  test("registerAsset accepts provider \"bunny\" in KNOWN_PROVIDERS", () => {
    expect(registry.KNOWN_PROVIDERS).toContain("bunny");
  });
});

/* ====================================================================== D */

describe("D. staged Bunny connection test (mocked endpoints, spec §8)", () => {
  test("STAGE 1: missing env → CONFIG_MISSING (names only, no request attempted)", async () => {
    const savedZone = process.env.BUNNY_STORAGE_ZONE;
    const savedPassword = process.env.BUNNY_STORAGE_PASSWORD;
    delete process.env.BUNNY_STORAGE_ZONE;
    delete process.env.BUNNY_STORAGE_PASSWORD;
    install(() => {
      throw new Error("no request may be made with a missing config");
    });
    try {
      const data = await providerTest.testBunnyProvider({ write: false });
      expect(data.result).toBe("CONFIG_MISSING");
      expect(data.stages[0].stage).toBe("config");
      expect(data.stages[0].code).toBe("CONFIG_MISSING");
      expect(data.stages[0].detail).toContain("BUNNY_STORAGE_ZONE");
      expect(data.stages[0].detail).toContain("BUNNY_STORAGE_PASSWORD");
      expect(data.stages[0].detail).not.toContain(FAKE_PASSWORD);
      expect(recorded).toHaveLength(0);
    } finally {
      process.env.BUNNY_STORAGE_ZONE = savedZone ?? FAKE_ZONE;
      process.env.BUNNY_STORAGE_PASSWORD = savedPassword ?? FAKE_PASSWORD;
    }
  });

  test("STAGE 2: HTTP 401 → AUTH_FAILED; only config+auth stages ran", async () => {
    install((r) => (r.url === ZONE_ROOT_URL ? new Response("Unauthorized", { status: 401 }) : new Response(null, { status: 500 })));
    const data = await providerTest.testBunnyProvider({ write: false });
    expect(data.result).toBe("AUTH_FAILED");
    expect(data.stages.map((s) => s.stage)).toEqual(["config", "auth"]);
    const auth = data.stages[1];
    expect(auth.code).toBe("HTTP_401");
    expect(auth.detail).toContain("Zone password");
    expect(auth.detail).not.toContain(FAKE_PASSWORD);
    // The auth request carried the zone password as the AccessKey header.
    expect(recorded).toHaveLength(1);
    expect(recorded[0].headers["AccessKey"]).toBe(FAKE_PASSWORD);
  });

  test("read-only test → OK (config + auth stages only, write unverified)", async () => {
    install(() => new Response("[]", { status: 200 }));
    const data = await providerTest.testBunnyProvider({ write: false });
    expect(data.result).toBe("OK");
    expect(data.write).toBe(false);
    expect(data.stages.map((s) => s.stage)).toEqual(["config", "auth"]);
    expect(data.notes.join(" ")).toContain("Write path unverified");
  });

  test("full write probe → OK_CDN_VERIFIED with the complete staged flow", async () => {
    install((r) => {
      if (r.method === "PUT") return new Response(null, { status: 201 });
      if (r.method === "DELETE") return new Response(null, { status: 200 });
      if (r.url.startsWith(`https://${STORAGE_HOST}/`)) {
        return deletedProbeUrls.has(r.url) ? new Response(null, { status: 404 }) : new Response("o", { status: 200 });
      }
      if (r.url.startsWith(`${FAKE_CDN}/uploads/media-infra-probe/`)) return new Response("o", { status: 200 });
      throw new Error(`unexpected URL ${r.url}`);
    });
    const data = await providerTest.testBunnyProvider({ write: true });
    expect(data.result).toBe("OK_CDN_VERIFIED");
    expect(data.stages.map((s) => s.stage)).toEqual(["config", "auth", "write", "retrieve", "cdn", "delete"]);
    expect(data.stages.every((s) => s.ok)).toBe(true);
    // The probe is confined to the media-infra-probe prefix and fully cleaned up.
    const putUrls = recorded.filter((r) => r.method === "PUT").map((r) => r.url);
    expect(putUrls).toHaveLength(1);
    expect(putUrls[0]).toContain("/uploads/media-infra-probe/");
    expect(putUrls[0]).toContain(`https://${STORAGE_HOST}/${FAKE_ZONE}/`);
    // CDN delivery was fetched through the configured Pull Zone.
    expect(recorded.some((r) => r.url.startsWith(`${FAKE_CDN}/uploads/media-infra-probe/`))).toBe(true);
  });

  test("CDN unreachable → CDN_UNVERIFIED (storage success NEVER claims delivery)", async () => {
    install((r) => {
      if (r.method === "PUT") return new Response(null, { status: 201 });
      if (r.method === "DELETE") return new Response(null, { status: 200 });
      if (r.url.startsWith(`${FAKE_CDN}/`)) return new Response(null, { status: 500 });
      if (r.url.startsWith(`https://${STORAGE_HOST}/`)) {
        return deletedProbeUrls.has(r.url) ? new Response(null, { status: 404 }) : new Response("o", { status: 200 });
      }
      throw new Error(`unexpected URL ${r.url}`);
    });
    const data = await providerTest.testBunnyProvider({ write: true });
    expect(data.result).toBe("CDN_UNVERIFIED");
    const cdnStage = data.stages.find((s) => s.stage === "cdn");
    expect(cdnStage?.ok).toBe(false);
    expect(data.notes.join(" ")).toContain("CDN delivery UNVERIFIED");
  });

  test("upload failure → WRITE_FAILED (no object left behind)", async () => {
    install((r) => {
      if (r.method === "PUT") return new Response(null, { status: 500 });
      if (r.method === "GET" && r.url === ZONE_ROOT_URL) return new Response("[]", { status: 200 });
      throw new Error(`unexpected request ${r.method} ${r.url}`);
    });
    const data = await providerTest.testBunnyProvider({ write: true });
    expect(data.result).toBe("WRITE_FAILED");
    expect(data.notes.join(" ")).toContain("No object was left behind");
  });

  test("no stage detail, code or note ever contains the zone password", async () => {
    install(() => new Response(null, { status: 500 }));
    const data = await providerTest.testBunnyProvider({ write: true });
    const surface = [data.result, data.notes.join(" "), ...data.stages.map((s) => `${s.stage} ${s.code} ${s.detail ?? ""}`)].join(" ");
    expect(surface).not.toContain(FAKE_PASSWORD);
  });
});

/* ====================================================================== E */

describe("E. env-schema boot validation for STORAGE_MODE=bunny", () => {
  const baseEnv: Record<string, string> = {
    STORAGE_MODE: "bunny",
    BUNNY_STORAGE_ZONE: "nomofee-uploads",
    BUNNY_STORAGE_PASSWORD: "zone-password",
    BUNNY_STORAGE_REGION: "sg",
    BUNNY_CDN_BASE_URL: "https://nomofee.b-cdn.net",
  };

  test("a fully valid bunny configuration produces zero problems", () => {
    expect(envSchema.runtimeEnvProblems(baseEnv)).toEqual([]);
  });

  test("missing vars are named (values never echoed)", () => {
    const env: Record<string, string> = { ...baseEnv };
    delete env.BUNNY_STORAGE_ZONE;
    delete env.BUNNY_STORAGE_PASSWORD;
    const problems = envSchema.runtimeEnvProblems(env);
    expect(problems.some((p) => p.includes("BUNNY_STORAGE_ZONE"))).toBe(true);
    expect(problems.some((p) => p.includes("BUNNY_STORAGE_PASSWORD"))).toBe(true);
  });

  test("an unsupported region code is flagged with the supported list", () => {
    const problems = envSchema.runtimeEnvProblems({ ...baseEnv, BUNNY_STORAGE_REGION: "moon" });
    expect(problems.some((p) => p.includes("BUNNY_STORAGE_REGION") && p.includes("syd"))).toBe(true);
  });

  test("a non-https or pathful CDN base URL is rejected", () => {
    expect(envSchema.runtimeEnvProblems({ ...baseEnv, BUNNY_CDN_BASE_URL: "http://insecure.example" }).length).toBeGreaterThan(0);
    expect(envSchema.runtimeEnvProblems({ ...baseEnv, BUNNY_CDN_BASE_URL: "https://x.example/some/path" }).length).toBeGreaterThan(0);
  });

  test("bunny vars are NOT demanded while another provider is active", () => {
    const problems = envSchema.runtimeEnvProblems({ STORAGE_MODE: "local" });
    expect(problems).toEqual([]);
    expect(problems.some((p) => p.includes("BUNNY"))).toBe(false);
  });
});
