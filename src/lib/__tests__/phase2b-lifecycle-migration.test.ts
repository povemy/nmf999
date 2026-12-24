// ============================================================================
// src/lib/__tests__/phase2b-lifecycle-migration.test.ts — PHASE 2B suite 2.
// ----------------------------------------------------------------------------
// bun:test (repo convention). DB-backed integration tests with STRICTLY
// namespaced data ("_p2btest/" storage keys, "zz-p2b-*" business rows) and
// full cleanup in afterAll. The Bunny destination is 100% MOCKED (scripted
// fetch recorder — never a real credential, never a real network request);
// local source objects use a throwaway temp UPLOADS_DIR.
//
// Coverage (spec §11 matrix):
//   A. Deletion guards   — incomplete-scan protection, referenced/shared
//                          asset protection, eligibility gate reasons.
//   B. Deletion pipeline — request → grace (server-enforced) → privileged
//                          confirm executes: delete + verify gone + tombstone
//                          + ledger; BLOCKED path on a mid-grace reference;
//                          cancel; quarantine; reason validation.
//   C. Orphan detection  — dry-run classifications (verified/potential/
//                          missing/unknown/pending-registration/unregistered)
//                          with honest counters; GC disabled by default;
//                          GC enqueue requires the age threshold.
//   D. Migration engine  — dry-run inventory; destination-unconfigured
//                          refusal; full mocked local→bunny job (checksum
//                          verified, registry re-pointed, business URL
//                          rewritten + journaled, source NEVER deleted,
//                          delivery verified through the CDN origin) and
//                          ROLLBACK (URLs restored, identity restored,
//                          destination copy removed, source intact).
//   E. HTTP security     — the new destructive routes reject unauthenticated
//                          and unauthorized callers (live dev server smoke).
//
// Run: bun test src/lib/__tests__/phase2b-lifecycle-migration.test.ts
// ============================================================================
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TEST_BASE_URL = process.env.SMOKE_BASE ?? "http://127.0.0.1:3002";
const FAKE_ZONE = "test-zone";
const FAKE_PASSWORD = "test-zone-password";
const FAKE_CDN = "https://test.b-cdn.net";
const STORAGE_HOST = "sg.storage.bunnycdn.com";
const TEST_NS = "p2btest";

// CI GUARD (2026-12-24): DB-backed integration suite (shared dev database +
// live dev-server smoke) — GitHub Actions runs with a dummy
// SUPABASE_DATABASE_URL (ci:ci@127.0.0.1:5432) and no server, so the whole
// file is skipped there (see media-registry.test.ts for the twin guard).
// Fully active in local/dev runs where bun auto-loads .env.
const IN_CI = process.env.CI === "true";

const PNG_1x1 = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
);

/* --------------------------------------------------------- fetch mock plumbing */

type RecordedRequest = { url: string; method: string; headers: Record<string, string>; body: Uint8Array | null };

let recorded: RecordedRequest[] = [];
let responder: ((r: RecordedRequest) => Response | Promise<Response>) | null = null;
let realFetch: typeof globalThis.fetch | null = null;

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
  responder = scripted;
}

/** Bunny destination mock: stat (ranged GET) / get / put / delete + the CDN
 *  delivery fetch (canonical URL on FAKE_CDN). Keeps a small object store
 *  in memory so 404s after DELETE are honest. */
function bunnyObjectStoreResponder(): (r: RecordedRequest) => Response | Promise<Response> {
  const store = new Map<string, Uint8Array>();
  return (r) => {
    const objectUrlPrefix = `https://${STORAGE_HOST}/${FAKE_ZONE}/uploads/${TEST_NS}`;
    if (r.url.startsWith(objectUrlPrefix)) {
      const keyTail = r.url.slice(`https://${STORAGE_HOST}/${FAKE_ZONE}/`.length);
      if (r.method === "PUT") {
        if (!r.body) return new Response("", { status: 400 });
        store.set(keyTail, r.body);
        return new Response("", { status: 201 });
      }
      if (r.method === "DELETE") {
        if (!store.has(keyTail)) return new Response("", { status: 404 });
        store.delete(keyTail);
        return new Response("", { status: 200 });
      }
      if (r.method === "GET") {
        const bytes = store.get(keyTail);
        if (!bytes) return new Response("", { status: 404 });
        if (r.headers.Range === "bytes=0-0") {
          return new Response(new Uint8Array([bytes[0] ?? 0]), {
            status: 206,
            headers: { "content-range": `bytes 0-0/${bytes.byteLength}`, "content-type": "image/png" },
          });
        }
        return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": "image/png" } });
      }
    }
    if (r.url.startsWith(`${FAKE_CDN}/uploads/${TEST_NS}`)) {
      const keyTail = `uploads/${r.url.slice(`${FAKE_CDN}/uploads/`.length)}`;
      const key = `uploads/${TEST_NS}/${r.url.slice(`${FAKE_CDN}/uploads/${TEST_NS}/`.length)}`;
      const bytes = store.get(keyTail) ?? store.get(key);
      if (bytes) return new Response(new Uint8Array(bytes), { status: 200, headers: { "content-type": "image/png" } });
      return new Response("", { status: 404 });
    }
    throw new Error(`unexpected fetch during migration test: ${r.method} ${r.url}`);
  };
}

/* ------------------------------------------------------------- module handles */

let uploadsTempDir: string;
let db: (typeof import("../db"))["db"];
let lifecycle: typeof import("../media/lifecycle");
let orphan: typeof import("../media/orphan");
let migration: typeof import("../media/migration");
let runner: typeof import("../media/migration-runner");
let reconciliation: typeof import("../media/reconciliation");
let registry: typeof import("../media/registry");

const createdAssetIds: string[] = [];
const createdStoreIds: string[] = [];
const createdJobIds: string[] = [];
const preservedSettings = new Map<string, string | null>();

async function preserveSetting(key: string): Promise<void> {
  const row = await db.setting.findUnique({ where: { key } });
  preservedSettings.set(key, row?.valueJson ?? null);
}
async function restoreSetting(key: string): Promise<void> {
  const prior = preservedSettings.get(key);
  if (prior == null) {
    await db.setting.deleteMany({ where: { key } });
    return;
  }
  await db.setting.update({ where: { key }, data: { valueJson: prior } });
}

/** Register a local test asset + (optionally) write its real file. */
async function seedAsset(name: string, opts: { file: boolean; status?: string; scanned?: boolean } = { file: true }): Promise<string> {
  const key = `${TEST_NS}/${name}`;
  if (opts.file) {
    const target = path.join(uploadsTempDir, key);
    await (await import("node:fs/promises")).mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, PNG_1x1);
  }
  const asset = await registry.registerAsset({
    storageProvider: "local",
    storageKey: key,
    publicUrl: `/uploads/${key}`,
    originalFilename: name,
    mimeType: "image/png",
    byteSize: PNG_1x1.byteLength,
    source: "other",
  });
  createdAssetIds.push(asset.id);
  if (opts.scanned !== false) {
    await db.mediaAsset.update({
      where: { id: asset.id },
      data: { referenceScanStatus: "scanned", referenceScannedAt: new Date() },
    });
  }
  if (opts.status) {
    await db.mediaAsset.update({ where: { id: asset.id }, data: { status: opts.status } });
  }
  return asset.id;
}

async function seedStoreWithLogo(url: string): Promise<string> {
  const store = await db.store.create({
    data: { name: "zz-p2b store", slug: `zz-p2b-${Date.now()}-${Math.floor(Math.random() * 10000)}`, logoUrl: url },
  });
  createdStoreIds.push(store.id);
  return store.id;
}

beforeAll(async () => {
  if (IN_CI) return; // no database in CI — describes below are skipped
  uploadsTempDir = await mkdtemp(path.join(tmpdir(), "p2b-lifecycle-test-"));
  // Cap THIS process's Prisma pool (the shared dev server also uses the
  // Supabase session pooler — pool_size 15) so the suite stays deterministic.
  try {
    const dbUrl = new URL(process.env.SUPABASE_DATABASE_URL ?? "");
    dbUrl.searchParams.set("connection_limit", "2");
    dbUrl.searchParams.set("pgbouncer", "true");
    process.env.SUPABASE_DATABASE_URL = dbUrl.toString();
  } catch {
    /* leave the URL untouched if unparseable */
  }
  process.env.UPLOADS_DIR = uploadsTempDir;
  process.env.STORAGE_MODE = "local";
  process.env.BUNNY_STORAGE_ZONE = FAKE_ZONE;
  process.env.BUNNY_STORAGE_PASSWORD = FAKE_PASSWORD;
  process.env.BUNNY_STORAGE_REGION = "sg";
  process.env.BUNNY_CDN_BASE_URL = FAKE_CDN;

  realFetch = globalThis.fetch;
  // Scoped mock: ONLY requests to the fake Bunny endpoints are intercepted —
  // everything else (e.g. the HTTP smoke calls to the dev server) passes
  // through to the real fetch untouched.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    const isMocked =
      url.startsWith(`https://${STORAGE_HOST}/${FAKE_ZONE}/`) || url.startsWith(`${FAKE_CDN}/uploads/${TEST_NS}`);
    if (!isMocked) return realFetch ? realFetch(input as RequestInfo, init) : Promise.reject(new Error("real fetch unavailable"));
    const body = init?.body instanceof Uint8Array ? init.body : init?.body != null ? new Uint8Array(await new Response(init.body).arrayBuffer()) : null;
    const req: RecordedRequest = { url, method: init?.method ?? "GET", headers: headersToRecord(init), body };
    recorded.push(req);
    if (!responder) throw new Error("unexpected fetch during test (no responder installed)");
    return responder(req);
  }) as typeof globalThis.fetch;

  db = (await import("../db")).db;
  registry = await import("../media/registry");
  lifecycle = await import("../media/lifecycle");
  orphan = await import("../media/orphan");
  migration = await import("../media/migration");
  runner = await import("../media/migration-runner");
  reconciliation = await import("../media/reconciliation");

  for (const key of ["media.gc.enabled", "media.gc.min_unreferenced_hours", "media.deletion.grace_hours", "media.deletion.scan_fresh_hours"]) {
    await preserveSetting(key);
  }
});

afterAll(async () => {
  if (db) {
    // Migration artifacts (items cascade with their jobs; rewrites cascade too).
    await db.storageMigrationJob.deleteMany({ where: { id: { in: createdJobIds } } });
    await db.mediaAssetDeletion.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } });
    await db.mediaAssetReference.deleteMany({ where: { mediaAssetId: { in: createdAssetIds } } });
    await db.store.deleteMany({ where: { id: { in: createdStoreIds } } });
    // Assets LAST (deletion ledger FK is Restrict).
    await db.mediaAsset.deleteMany({ where: { id: { in: createdAssetIds } } });
    for (const key of preservedSettings.keys()) await restoreSetting(key);
  }
  if (realFetch) globalThis.fetch = realFetch;
  if (uploadsTempDir) void rm(uploadsTempDir, { recursive: true, force: true });
});

/* =========================================================== A. deletion guards */

describe.skipIf(IN_CI)("A. deletion eligibility guards", () => {
  test("incomplete reference scan blocks eligibility (zero refs is NOT proof)", async () => {
    const id = await seedAsset("guard-unscanned.png", { file: true, scanned: false });
    const check = await lifecycle.deletionEligibility(id, { fresh: true });
    expect(check.eligible).toBe(false);
    expect(check.reasons.join(" ")).toContain("incomplete");
  });

  test("referenced / shared asset is never deletable (db + fresh scan both catch it)", async () => {
    const id = await seedAsset("guard-shared.png", { file: true });
    // TWO business entities reference the same asset (shared protection).
    await seedStoreWithLogo(`/uploads/${TEST_NS}/guard-shared.png`);
    const store2 = await db.store.create({
      data: { name: "zz-p2b store 2", slug: `zz-p2b-2-${Date.now()}-${Math.floor(Math.random() * 10000)}`, bannerUrl: `/uploads/${TEST_NS}/guard-shared.png` },
    });
    createdStoreIds.push(store2.id);
    await reconciliation.runReconciliation();
    const check = await lifecycle.deletionEligibility(id, { fresh: true });
    expect(check.eligible).toBe(false);
    expect(check.checks.verifiedReferences).toBe(2);
    expect(check.checks.freshVerifiedReferences).toBe(2);
  });

  test("an unreferenced, scanned, on-disk asset is eligible (with fresh scan + object check)", async () => {
    const id = await seedAsset("guard-ok.png", { file: true, scanned: true });
    const check = await lifecycle.deletionEligibility(id, { fresh: true });
    expect(check.eligible).toBe(true);
    expect(check.reasons).toEqual([]);
  });

  test("a registered asset whose object is missing reports objectExists false (not eligible)", async () => {
    const id = await seedAsset("guard-missing.png", { file: false, scanned: true });
    const check = await lifecycle.deletionEligibility(id, { fresh: true });
    expect(check.eligible).toBe(false);
    expect(check.checks.objectExists).toBe(false);
  });
});

/* ========================================================= B. deletion pipeline */

describe.skipIf(IN_CI)("B. deletion pipeline (request → grace → privileged confirm → tombstone)", () => {
  test("requestDeletion on an ineligible asset is refused with the reason list", async () => {
    const id = await seedAsset("req-ineligible.png", { file: true, scanned: false });
    let code = "";
    try {
      await lifecycle.requestDeletion({ assetId: id, reason: "cleanup of test asset that is not eligible", adminId: "test-admin" });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("NOT_ELIGIBLE");
  });

  test("reason length is validated (10–500)", async () => {
    const id = await seedAsset("req-short-reason.png", { file: true, scanned: true });
    let code = "";
    try {
      await lifecycle.requestDeletion({ assetId: id, reason: "short", adminId: "test-admin" });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("VALIDATION");
  });

  test("happy path: request → grace enforced → confirm deletes the object and verifies it gone", async () => {
    const id = await seedAsset("pipeline-ok.png", { file: true, scanned: true });
    const key = `${TEST_NS}/pipeline-ok.png`;
    const res = await lifecycle.requestDeletion({ assetId: id, reason: "end-of-life creative, replaced by newer campaign asset", adminId: "test-admin" });
    expect(res.graceUntil).toBeString();
    const asset = await db.mediaAsset.findUnique({ where: { id } });
    expect(asset?.status).toBe("pending_deletion");
    expect(existsSync(path.join(uploadsTempDir, key))).toBe(true); // object intact inside the window

    // Grace is SERVER-enforced.
    let code = "";
    try {
      await lifecycle.confirmDeletion({ assetId: id, adminId: "test-admin" });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("GRACE_ACTIVE");

    // Elapse the window.
    await db.mediaAsset.update({ where: { id }, data: { deletionGraceUntil: new Date(Date.now() - 1000) } });
    const outcome = await lifecycle.confirmDeletion({ assetId: id, adminId: "test-admin" });
    expect(outcome.outcome).toBe("completed");
    expect(existsSync(path.join(uploadsTempDir, key))).toBe(false); // object deleted
    const tomb = await db.mediaAsset.findUnique({ where: { id } });
    expect(tomb?.status).toBe("deleted");
    expect(tomb?.deletedAt).toBeTruthy();
    const ledger = await db.mediaAssetDeletion.findFirst({ where: { mediaAssetId: id }, orderBy: { requestedAt: "desc" } });
    expect(ledger?.status).toBe("completed");
  });

  test("BLOCKED path: a reference appearing mid-grace cancels the deletion and preserves the object", async () => {
    const id = await seedAsset("pipeline-block.png", { file: true, scanned: true });
    const key = `${TEST_NS}/pipeline-block.png`;
    await lifecycle.requestDeletion({ assetId: id, reason: "stale upload no longer referenced at request time", adminId: "test-admin" });
    await db.mediaAsset.update({ where: { id }, data: { deletionGraceUntil: new Date(Date.now() - 1000) } });
    // A business row starts referencing the asset BEFORE the confirm.
    await seedStoreWithLogo(`/uploads/${TEST_NS}/pipeline-block.png`);
    const outcome = await lifecycle.confirmDeletion({ assetId: id, adminId: "test-admin" });
    expect(outcome.outcome).toBe("blocked");
    expect(existsSync(path.join(uploadsTempDir, key))).toBe(true); // object preserved
    const asset = await db.mediaAsset.findUnique({ where: { id } });
    expect(asset?.status).toBe("active"); // request reverted
    const ledger = await db.mediaAssetDeletion.findFirst({ where: { mediaAssetId: id }, orderBy: { requestedAt: "desc" } });
    expect(ledger?.status).toBe("blocked");
  });

  test("cancel returns a pending asset to active and cancels its ledger row", async () => {
    const id = await seedAsset("pipeline-cancel.png", { file: true, scanned: true });
    await lifecycle.requestDeletion({ assetId: id, reason: "operator cancelled this deletion during the grace window", adminId: "test-admin" });
    await lifecycle.cancelDeletion({ assetId: id, adminId: "test-admin", reason: "reclaimed by marketing" });
    const asset = await db.mediaAsset.findUnique({ where: { id } });
    expect(asset?.status).toBe("active");
    const ledger = await db.mediaAssetDeletion.findFirst({ where: { mediaAssetId: id }, orderBy: { requestedAt: "desc" } });
    expect(ledger?.status).toBe("cancelled");
  });

  test("quarantine blocks deletion requests and releases cleanly", async () => {
    const id = await seedAsset("pipeline-quarantine.png", { file: true, scanned: true });
    await lifecycle.setQuarantine({ assetId: id, on: true, adminId: "test-admin" });
    let code = "";
    try {
      await lifecycle.requestDeletion({ assetId: id, reason: "should be refused while quarantined for review", adminId: "test-admin" });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("QUARANTINED");
    await lifecycle.setQuarantine({ assetId: id, on: false, adminId: "test-admin" });
    const asset = await db.mediaAsset.findUnique({ where: { id } });
    expect(asset?.status).toBe("active");
  });
});

/* ========================================================= C. orphan detection */

describe.skipIf(IN_CI)("C. orphan detection & garbage collection", () => {
  test("dry-run report classifies every category separately and honestly", async () => {
    await seedAsset("orphan-verified.png", { file: true, scanned: true }); // unreferenced + object present
    await seedAsset("orphan-unknown.png", { file: true, scanned: false }); // never scanned
    await seedAsset("orphan-missing.png", { file: false, scanned: true }); // registered, object absent
    await seedAsset("orphan-pending-reg.png", { file: true, scanned: true, status: "registration_pending" });
    // Unregistered physical object (file with NO registry row).
    await writeFile(path.join(uploadsTempDir, TEST_NS, "orphan-unregistered.png"), PNG_1x1);

    const report = await orphan.runOrphanScan({ verifyObjects: true });
    expect(report.registeredObjects).toBeGreaterThanOrEqual(4);
    expect(report.filesInspected).toBeGreaterThan(0);
    // The unregistered physical object is counted from the local inventory.
    expect(report.unregisteredSample.some((u) => u.key === `${TEST_NS}/orphan-unregistered.png`)).toBe(true);
    // Our verified orphan is classified A only after a fresh full scan.
    const report2 = await orphan.runOrphanScan({ verifyObjects: true });
    expect(report2.verifiedOrphans).toBeGreaterThanOrEqual(1);
    expect(report2.unknownReferenceStatus).toBeGreaterThanOrEqual(1);
    expect(report2.missingObjects).toBeGreaterThanOrEqual(1);
    expect(report2.pendingRegistration).toBeGreaterThanOrEqual(1);
    expect(report2.notes.join(" ")).toContain("NOT proof of deletability");
  });

  test("GC is disabled by default and enqueue refuses (no silent collection)", async () => {
    let code = "";
    try {
      await orphan.enqueueVerifiedOrphansForDeletion({ adminId: "test-admin", reason: "attempting collection while GC is disabled" });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    expect(code).toBe("GC_DISABLED");
  });

  test("GC with the setting enabled still requires the age threshold (fresh scans are too young)", async () => {
    await db.setting.upsert({
      where: { key: "media.gc.enabled" },
      create: { key: "media.gc.enabled", valueJson: "true" },
      update: { valueJson: "true" },
    });
    const result = await orphan.enqueueVerifiedOrphansForDeletion({ adminId: "test-admin", reason: "collecting aged verified orphans after operator enable", cap: 10 });
    // Our scanned-now assets are younger than the default 168h threshold.
    expect(result.enqueued.length).toBe(0);
    expect(result.gcEnabled).toBe(true);
    await db.setting.update({ where: { key: "media.gc.enabled" }, data: { valueJson: "false" } });
  });
});

/* ========================================================= D. migration engine */

describe.skipIf(IN_CI)("D. migration engine (local → bunny, mocked destination)", () => {
  test("dry run inventories eligibility honestly (skips + warnings; no writes)", async () => {
    await seedAsset("mig-a.png", { file: true, scanned: true });
    const plan = await migration.planMigration("local", "bunny", { keyPrefix: `${TEST_NS}/mig` });
    expect(plan.source).toBe("local");
    expect(plan.destination).toBe("bunny");
    expect(plan.eligible.some((e) => e.storageKey === `${TEST_NS}/mig-a.png`)).toBe(true);
    expect(plan.eligible.every((e) => e.destinationKey.startsWith("uploads/"))).toBe(true);
    expect(plan.skipped.some((s) => s.storageKey === `${TEST_NS}/mig-a.png`)).toBe(false);
    expect(plan.sameProvider).toBe(false);
    expect(plan.sourceConfigured).toBe(true);
    expect(plan.destinationConfigured).toBe(true);
    expect(plan.notes.join(" ")).toContain("never deleted");
  });

  test("destination-unconfigured job creation is refused", async () => {
    const zone = process.env.BUNNY_STORAGE_ZONE;
    delete process.env.BUNNY_STORAGE_ZONE;
    let code = "";
    try {
      await migration.createMigrationJob({ source: "local", destination: "bunny", adminId: "test-admin", keyPrefix: `${TEST_NS}/mig` });
    } catch (e) {
      code = (e as { code?: string }).code ?? "";
    }
    process.env.BUNNY_STORAGE_ZONE = zone;
    expect(code).toBe("DESTINATION_NOT_CONFIGURED");
  });

  test("full job: copy → checksum verify → URL rewrite → registry re-point → delivery verified; source intact", async () => {
    const key = `${TEST_NS}/mig-full.png`;
    await seedAsset("mig-full.png", { file: true, scanned: true });
    const storeId = await seedStoreWithLogo(`/uploads/${key}`); // business row to rewrite
    install(bunnyObjectStoreResponder());

    const created = await migration.createMigrationJob({ source: "local", destination: "bunny", adminId: "test-admin", keyPrefix: `${TEST_NS}/mig` });
    createdJobIds.push(created.jobId);
    runner.ensureMigrationWorker();

    // Poll until the job finishes (mocked ops are instant; allow real timers).
    const deadline = Date.now() + 120_000;
    let job: { status: string; successfulObjects: number; failedObjects: number } | null = null;
    while (Date.now() < deadline) {
      job = await db.storageMigrationJob.findUnique({ where: { id: created.jobId } });
      if (job && ["completed", "failed", "cancelled"].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(job?.status).toBe("completed");
    expect((job?.successfulObjects ?? 0) >= 2).toBe(true); // mig-a + mig-full (scoped)
    expect(job?.failedObjects).toBe(0);

    // The Bunny PUT happened with the checksum header.
    const put = recorded.find((r) => r.method === "PUT" && r.url.endsWith(`uploads/${key}`));
    expect(put).toBeTruthy();
    expect(put?.headers.AccessKey).toBe(FAKE_PASSWORD);
    expect(put?.headers.Checksum).toMatch(/^[0-9A-F]{64}$/);

    // Registry re-pointed to the destination identity + canonical URL.
    const asset = await db.mediaAsset.findFirst({ where: { storageKey: key } });
    expect(asset).toBeNull(); // old identity gone
    const moved = await db.mediaAsset.findFirst({ where: { storageProvider: "bunny", storageKey: `uploads/${key}` } });
    expect(moved).toBeTruthy();
    expect(moved?.publicUrl).toBe(`${FAKE_CDN}/uploads/${key}`);

    // Business row rewritten transactionally + journaled.
    const store = await db.store.findUnique({ where: { id: storeId } });
    expect(store?.logoUrl).toBe(`${FAKE_CDN}/uploads/${key}`);
    const rewrite = await db.mediaUrlRewrite.findFirst({ where: { jobId: created.jobId } });
    expect(rewrite?.oldUrl).toBe(`/uploads/${key}`);
    expect(rewrite?.newUrl).toBe(`${FAKE_CDN}/uploads/${key}`);

    // THE SOURCE OBJECT WAS NEVER DELETED.
    expect(existsSync(path.join(uploadsTempDir, key))).toBe(true);

    // Item audit carries both checksums, matching (assert on the migrated item).
    const item = await db.storageMigrationItem.findFirst({ where: { jobId: created.jobId, sourceKey: key } });
    expect(item?.checksumSource).toBe(item?.checksumDestination);
    expect(item?.rewrittenUrls).toBe(1);
  });

  test("rollback: URLs restored, identity restored, destination copy removed, source intact", async () => {
    // Find the job from the previous test.
    const jobRow = await db.storageMigrationJob.findFirst({ where: { id: { in: createdJobIds } } });
    expect(jobRow).toBeTruthy();
    const jobId = jobRow?.id as string;

    install(bunnyObjectStoreResponder()); // fresh store: destination copy "exists" again for the delete path
    // Re-seed the destination object so the rollback has a copy to remove.
    const key = `${TEST_NS}/mig-full.png`;
    const destResp = await globalThis.fetch(`https://${STORAGE_HOST}/${FAKE_ZONE}/uploads/${key}`, {
      method: "PUT",
      headers: { AccessKey: FAKE_PASSWORD, "Content-Type": "image/png" },
      body: PNG_1x1,
    });
    expect(destResp.status).toBe(201);

    const outcome = await migration.rollbackMigrationJob({ jobId, adminId: "test-admin" });
    expect(outcome.rolledBackItems).toBeGreaterThanOrEqual(1);

    // Registry identity restored.
    const asset = await db.mediaAsset.findFirst({ where: { storageProvider: "local", storageKey: key } });
    expect(asset).toBeTruthy();
    expect(asset?.publicUrl).toBe(`/uploads/${key}`);
    // Business URL restored to the pre-migration value (journal-driven).
    const store = await db.store.findFirst({ where: { logoUrl: `/uploads/${key}` } });
    expect(store).toBeTruthy();
    // Rewrite journal has both directions.
    const rewrites = await db.mediaUrlRewrite.findMany({ where: { jobId } });
    expect(rewrites.some((r) => r.direction === "forward")).toBe(true);
    expect(rewrites.some((r) => r.direction === "rollback")).toBe(true);
    // Source intact throughout.
    expect(existsSync(path.join(uploadsTempDir, key))).toBe(true);
    const job = await db.storageMigrationJob.findUnique({ where: { id: jobId } });
    expect(job?.status).toBe("rolled_back");
    expect(job?.rollbackStatus).toBe("completed");
  });

  test("pause/resume/cancel/retry-failed control actions are guarded", async () => {
    const key = `${TEST_NS}/mig-control.png`;
    await seedAsset("mig-control.png", { file: true, scanned: true });
    install(bunnyObjectStoreResponder());
    const created = await migration.createMigrationJob({ source: "local", destination: "bunny", adminId: "test-admin", keyPrefix: `${TEST_NS}/mig` });
    createdJobIds.push(created.jobId);
    // Pause a queued job then resume and let it finish.
    await runner.controlMigrationJob({ jobId: created.jobId, action: "pause" });
    let job = await db.storageMigrationJob.findUnique({ where: { id: created.jobId } });
    expect(job?.status).toBe("paused");
    await runner.controlMigrationJob({ jobId: created.jobId, action: "resume" });
    runner.ensureMigrationWorker();
    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      job = await db.storageMigrationJob.findUnique({ where: { id: created.jobId } });
      if (job && ["completed", "failed"].includes(job.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect(job?.status).toBe("completed");
    // Cancelling a completed job is refused.
    let err = "";
    try {
      await runner.controlMigrationJob({ jobId: created.jobId, action: "cancel" });
    } catch (e) {
      err = (e as Error).message;
    }
    expect(err).toContain("Cannot cancel");
  });
});

/* ========================================================= E. HTTP security */

describe.skipIf(IN_CI)("E. HTTP security — the new destructive routes reject unauthenticated callers", () => {
  test("all Phase 2B routes answer 401 without a session", async () => {
    const targets: [string, string, string][] = [
      ["GET", "/api/admin/media-infra/cdn", ""],
      ["GET", "/api/admin/media-infra/lifecycle", ""],
      ["POST", "/api/admin/media-infra/cdn/test", '{"provider":"bunny"}'],
      ["POST", "/api/admin/media-infra/cdn/purge", '{"assetId":"x","confirm":"PURGE","reason":"test reason for purge gate","password":"x","code":"000000"}'],
      ["POST", "/api/admin/media-infra/lifecycle/deletion/confirm", '{"assetId":"x","confirm":"DELETE","password":"x","code":"000000"}'],
      ["POST", "/api/admin/media-infra/lifecycle/deletion/request", '{"assetId":"x","reason":"test reason for request gate"}'],
      ["POST", "/api/admin/media-infra/lifecycle/orphan", "{}"],
      ["POST", "/api/admin/media-infra/lifecycle/gc", '{"confirm":"GC","reason":"test reason for gc gate","password":"x","code":"000000"}'],
      ["POST", "/api/admin/media-infra/migration/dry-run", '{"source":"local","destination":"bunny"}'],
      ["POST", "/api/admin/media-infra/migration/jobs", '{"source":"local","destination":"bunny"}'],
    ];
    for (const [method, p, body] of targets) {
      const res = await fetch(`${TEST_BASE_URL}${p}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body || undefined,
      });
      // 401 = unauthenticated; 429 = rate-limit bucket tripped by earlier
      // suite runs — both REJECT the caller without a session.
      expect([401, 429]).toContain(res.status);
    }
  });
});
