// ============================================================================
// src/lib/__tests__/phase2b-storage-objects.test.ts — PHASE 2B suite 1.
// ----------------------------------------------------------------------------
// bun:test (repo convention). Coverage (spec §11 matrix):
//   A. Local object ops   — put/exists/stat/get/delete round-trip on a temp
//                           UPLOADS_DIR; delete-of-missing throws; directory
//                           delete refused; traversal keys rejected with ZERO
//                           filesystem effects; bounded list.
//   B. Bunny object ops  — 100% MOCKED fetch: stat (206 Content-Range →
//                           bytes; 404 → null; 401 → throws), get (404 →
//                           null; 200 → bytes), delete (200 → ok; 404 →
//                           throws), put (Checksum header shape), list (JSON
//                           directory listing; hostile entry names filtered;
//                           recursive walk).
//   C. Provider surface  — providerConfigured / providerPublicBase /
//                           publicUrlFor; destinationKeyFor conversions
//                           (local↔object-store key conventions).
//   D. Reference matching — canonicalKeysForUrl: Bunny CDN origin now
//                           matches (Phase 2B expansion); site-relative
//                           /uploads maps to bunny+r2 keys; foreign origins
//                           never match.
// No real credentials; the fetch mock rejects any request outside the fixed
// fake endpoints.
// Run: bun test src/lib/__tests__/phase2b-storage-objects.test.ts
// ============================================================================
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, mkdir, writeFile, stat as fsStat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const FAKE_ZONE = "test-zone";
const FAKE_PASSWORD = "test-zone-password";
const FAKE_REGION = "sg";
const FAKE_CDN = "https://test.b-cdn.net";
const STORAGE_HOST = "sg.storage.bunnycdn.com";
const OBJECT_URL = `https://${STORAGE_HOST}/${FAKE_ZONE}/uploads`;

let uploadsTempDir: string;
let objects: typeof import("../storage/objects");
let bunny: typeof import("../storage/bunny");
let references: typeof import("../media/references");

/* --------------------------------------------------------- fetch mock plumbing */

type RecordedRequest = { url: string; method: string; headers: Record<string, string>; body?: Uint8Array | null };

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

beforeAll(async () => {
  uploadsTempDir = await mkdtemp(path.join(tmpdir(), "p2b-objects-test-"));
  // Env BEFORE importing storage-dependent modules (storage/index reads
  // UPLOADS_DIR once per process; bunny context caches on first use).
  process.env.UPLOADS_DIR = uploadsTempDir;
  process.env.BUNNY_STORAGE_ZONE = FAKE_ZONE;
  process.env.BUNNY_STORAGE_PASSWORD = FAKE_PASSWORD;
  process.env.BUNNY_STORAGE_REGION = FAKE_REGION;
  process.env.BUNNY_CDN_BASE_URL = FAKE_CDN;

  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url;
    let body: Uint8Array | null = null;
    if (init?.body != null) {
      body = init.body instanceof Uint8Array ? init.body : new Uint8Array(await new Response(init.body).arrayBuffer());
    }
    const req: RecordedRequest = { url, method: init?.method ?? "GET", headers: headersToRecord(init), body };
    recorded.push(req);
    if (!responder) throw new Error("unexpected fetch during test (no responder installed)");
    return responder(req);
  }) as typeof globalThis.fetch;
});

afterAll(() => {
  if (realFetch) globalThis.fetch = realFetch;
  if (uploadsTempDir) void rm(uploadsTempDir, { recursive: true, force: true });
});

/* --------------------------------------------------------------- A. local ops */

describe("A. local object operations", () => {
  beforeAll(async () => {
    uploadsTempDir = await mkdtemp(path.join(tmpdir(), "p2b-objects-test-"));
    process.env.UPLOADS_DIR = uploadsTempDir;
    objects = await import("../storage/objects");
  });

  test("put → exists → stat → get → delete → gone round-trip", async () => {
    const key = "p2btest/dir-a/file.png";
    await objects.putObject("local", key, new Uint8Array([1, 2, 3, 4]));
    expect(await objects.objectExists("local", key)).toBe(true);
    const st = await objects.statObject("local", key);
    expect(st?.bytes).toBe(4);
    expect(st?.key).toBe(key);
    const got = await objects.getObject("local", key);
    expect(Array.from(got?.bytes ?? [])).toEqual([1, 2, 3, 4]);
    await objects.deleteObject("local", key);
    expect(await objects.objectExists("local", key)).toBe(false);
    const gone = await objects.statObject("local", key);
    expect(gone).toBeNull();
    const gotGone = await objects.getObject("local", key);
    expect(gotGone).toBeNull();
  });

  test("delete of a missing object throws (never a silent success)", async () => {
    let err: unknown = null;
    try {
      await objects.deleteObject("local", "p2btest/never-existed.png");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("not found");
  });

  test("directory deletion is refused (only regular files)", async () => {
    await mkdir(path.join(uploadsTempDir, "p2btest", "dir-only"), { recursive: true });
    let err: unknown = null;
    try {
      await objects.deleteObject("local", "p2btest/dir-only");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("not a regular file");
    // directory itself untouched
    expect((await fsStat(path.join(uploadsTempDir, "p2btest", "dir-only"))).isDirectory()).toBe(true);
  });

  test("traversal keys are rejected with zero filesystem effects", async () => {
    const guard = async (bad: string) => {
      let err: unknown = null;
      try {
        await objects.deleteObject("local", bad);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain("storage/objects");
    };
    await guard("../escape.png");
    await guard("a/../../escape.png");
    await guard("/absolute.png");
    await guard("ok/then/..");
    // Nothing escaped the temp root (the temp dir's parent is untouched).
    const parent = await import("node:fs/promises");
    const entries = await parent.readdir(path.dirname(uploadsTempDir));
    expect(entries.some((e) => e.startsWith("escape"))).toBe(false);
  });

  test("bounded local list finds nested files with sizes", async () => {
    await writeFile(path.join(uploadsTempDir, "p2btest", "n1.png"), new Uint8Array([1, 2, 3]));
    await writeFile(path.join(uploadsTempDir, "p2btest", "dir-a", "n2.png"), new Uint8Array([1, 2, 3, 4]));
    const inv = await objects.listObjects("local", { prefix: "p2btest" });
    expect(inv.entries.length).toBeGreaterThanOrEqual(2);
    expect(inv.entries.every((e) => e.key.startsWith("p2btest/"))).toBe(true);
  });
});

/* -------------------------------------------------------------- B. bunny ops */

describe("B. bunny object operations (mocked fetch)", () => {
  beforeAll(async () => {
    bunny = await import("../storage/bunny");
    bunny.__resetBunnyContextForTests();
  });

  test("stat: 206 with Content-Range returns the total size without a body download", async () => {
    install((r) => {
      if (r.method === "GET" && r.url === `${OBJECT_URL}/campaigns/a.png`) {
        return new Response(new Uint8Array([32]), {
          status: 206,
          headers: { "content-range": "bytes 0-0/12345", "content-type": "image/png", "last-modified": "Wed, 21 Dec 2026 10:00:00 GMT" },
        });
      }
      throw new Error(`unexpected url ${r.url}`);
    });
    const st = await bunny.bunnyStatObject("uploads/campaigns/a.png");
    expect(st?.bytes).toBe(12345);
    expect(st?.lastModified).toContain("21 Dec 2026");
    expect(recorded[0].headers.Range).toBe("bytes=0-0");
    expect(recorded[0].headers.AccessKey).toBe(FAKE_PASSWORD);
  });

  test("stat: 404 → null (first-class not-found)", async () => {
    install(() => new Response("not found", { status: 404 }));
    expect(await bunny.bunnyStatObject("uploads/missing.png")).toBeNull();
  });

  test("get: 200 → bytes + content-type; 404 → null", async () => {
    install((r) => {
      if (r.url === `${OBJECT_URL}/campaigns/a.png`) return new Response(new Uint8Array([9, 9, 9]), { status: 200, headers: { "content-type": "image/png" } });
      return new Response("", { status: 404 });
    });
    const got = await bunny.bunnyGetObject("uploads/campaigns/a.png");
    expect(Array.from(got?.bytes ?? [])).toEqual([9, 9, 9]);
    expect(got?.contentType).toBe("image/png");
    expect(await bunny.bunnyGetObject("uploads/none.png")).toBeNull();
  });

  test("delete: 200 → resolves; 404 → throws with the key", async () => {
    install((r) => (r.method === "DELETE" && r.url === `${OBJECT_URL}/campaigns/a.png` ? new Response("", { status: 200 }) : new Response("", { status: 404 })));
    await bunny.bunnyDeleteObject("uploads/campaigns/a.png");
    let err: unknown = null;
    try {
      await bunny.bunnyDeleteObject("uploads/gone.png");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("uploads/gone.png");
  });

  test("put: AccessKey + uppercase-hex Checksum + binary body (upload shape unchanged)", async () => {
    install(() => new Response("", { status: 201 }));
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    await bunny.bunnyPutObject("uploads/p2b/x.png", bytes, "image/png");
    const req = recorded[0];
    expect(req.method).toBe("PUT");
    expect(req.headers.AccessKey).toBe(FAKE_PASSWORD);
    expect(req.headers["Content-Type"]).toBe("image/png");
    expect(req.headers.Checksum).toBe("74F81FE167D99B4CB41D6D0CCDA82278CAEE9F3E2F25D5E5A3936FF3DCEC60D0");
  });

  test("list: JSON directory listing walks directories and assembles keys from the KNOWN prefix", async () => {
    install((r) => {
      if (r.method === "GET" && r.url === `${OBJECT_URL}/`) {
        return Response.json([
          { ObjectName: "campaigns", IsDirectory: true },
          { ObjectName: "root.png", Length: 11 },
          { ObjectName: "../evil.png", Length: 99 }, // hostile — filtered
        ]);
      }
      if (r.method === "GET" && r.url === `${OBJECT_URL}/campaigns/`) {
        return Response.json([{ ObjectName: "a.png", Length: 123 }, { objectName: "b.png", length: 45 }]);
      }
      throw new Error(`unexpected listing url ${r.url}`);
    });
    const { entries, truncated } = await bunny.bunnyListObjects("uploads/", { maxEntries: 100, maxMs: 5000 });
    expect(truncated).toBe(false);
    expect(entries.map((e) => e.key).sort()).toEqual(["uploads/campaigns/a.png", "uploads/campaigns/b.png", "uploads/root.png"]);
    expect(entries.find((e) => e.key === "uploads/campaigns/a.png")?.bytes).toBe(123);
  });

  test("errors are redacted — the password never appears in any message", async () => {
    install(() => new Response("Unauthorized", { status: 401 }));
    let msg = "";
    try {
      await bunny.bunnyDeleteObject("uploads/x.png");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toContain(FAKE_PASSWORD);
    install(() => {
      throw new Error("socket hang up mid-transfer");
    });
    try {
      await bunny.bunnyStatObject("uploads/y.png");
    } catch (e) {
      expect((e as Error).message).not.toContain("socket hang up");
    }
  });
});

/* -------------------------------------------------------- C. provider surface */

describe("C. provider surface (objects.ts dispatch + key conversion)", () => {
  beforeAll(async () => {
    if (!objects) objects = await import("../storage/objects");
  });

  test("providerConfigured reflects env presence per provider", () => {
    expect(objects.providerConfigured("local")).toBe(true);
    expect(objects.providerConfigured("bunny")).toBe(true); // fake env set in beforeAll
    const hadR2 = process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCOUNT_ID;
    expect(objects.providerConfigured("r2")).toBe(false);
    if (hadR2) process.env.R2_ACCOUNT_ID = hadR2;
  });

  test("publicUrlFor builds canonical URLs (site-relative local, absolute bunny)", () => {
    expect(objects.publicUrlFor("local", "camp/x.png")).toBe("/uploads/camp/x.png");
    expect(objects.publicUrlFor("bunny", "uploads/camp/x.png")).toBe(`${FAKE_CDN}/uploads/camp/x.png`);
  });

  test("destinationKeyFor converts provider key conventions correctly", async () => {
    const { destinationKeyFor } = await import("../media/migration");
    expect(destinationKeyFor("local", "campaigns/x.png", "bunny")).toBe("uploads/campaigns/x.png");
    expect(destinationKeyFor("local", "campaigns/x.png", "r2")).toBe("uploads/campaigns/x.png");
    expect(destinationKeyFor("r2", "uploads/campaigns/x.png", "local")).toBe("campaigns/x.png");
    expect(destinationKeyFor("bunny", "uploads/campaigns/x.png", "local")).toBe("campaigns/x.png");
    expect(destinationKeyFor("r2", "uploads/x.png", "bunny")).toBe("uploads/x.png");
    expect(destinationKeyFor("r2", "uploads/x.png", "r2")).toBe("uploads/x.png");
    expect(destinationKeyFor("bunny", "not-uploads/x.png", "local")).toBeNull();
  });
});

/* ---------------------------------------------------- D. reference matching */

describe("D. canonicalKeysForUrl — Phase 2B Bunny-origin expansion", () => {
  beforeAll(async () => {
    references = await import("../media/references");
  });

  test("site-relative /uploads maps to local AND both object-store keys", () => {
    const keys = references.canonicalKeysForUrl("/uploads/campaigns/x.png");
    expect(keys?.localKey).toBe("campaigns/x.png");
    expect(keys?.r2Key).toBe("uploads/campaigns/x.png");
    expect(keys?.bunnyKey).toBe("uploads/campaigns/x.png");
  });

  test("absolute Bunny CDN origin matches the bunny key (Phase 2B)", () => {
    const keys = references.canonicalKeysForUrl(`${FAKE_CDN}/uploads/campaigns/x.png`);
    expect(keys?.bunnyKey).toBe("uploads/campaigns/x.png");
    expect(keys?.localKey).toBeNull();
    expect(keys?.r2Key).toBeNull();
  });

  test("foreign absolute origins never match", () => {
    expect(references.canonicalKeysForUrl("https://evil.example/uploads/campaigns/x.png")).toBeNull();
    expect(references.canonicalKeysForUrl("https://sub.test.b-cdn.net/uploads/x.png")).toBeNull();
  });
});
