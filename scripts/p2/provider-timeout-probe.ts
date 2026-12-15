// ============================================================================
// p2/provider-timeout-probe.ts — P2-CHG-E1 verification: Curlec + EasyParcel
// fetch transports now abort at CURLEC_TIMEOUT_MS / EASYPARCEL_TIMEOUT_MS.
// ----------------------------------------------------------------------------
// Method: a local black-hole HTTP server (accepts, never responds) on :3211;
// both provider test-mode Settings are flipped OFF for the duration (the DB
// check is per-call, restored immediately after) so the adapters resolve ENV
// credentials and take the REAL network path against the black hole. With
// timeouts of 800 ms every call must surface the provider error WELL before
// the unbounded old behaviour (hang forever).
// Restores both Settings to true on exit (finally).
// ============================================================================
import { createServer } from "node:http";
import { PrismaClient } from "@prisma/client";
import { writeFileSync, mkdirSync } from "node:fs";

const db = new PrismaClient({ log: [] });
const BLACKHOLE_PORT = 3211;
const results: Record<string, unknown> = { capturedAt: new Date().toISOString() };

// 1. black-hole server: accept connections, never respond.
const server = createServer(() => {
  /* swallow — never respond */
});
await new Promise<void>((res) => server.listen(BLACKHOLE_PORT, "127.0.0.1", res));

async function setTestMode(key: string, value: boolean) {
  await db.setting.upsert({ where: { key }, create: { key, valueJson: JSON.stringify(value) }, update: { valueJson: JSON.stringify(value) } });
}

try {
  // --- Curlec transport timeout ---
  process.env.CURLEC_API_BASE = `http://127.0.0.1:${BLACKHOLE_PORT}`;
  process.env.CURLEC_TIMEOUT_MS = "800";
  process.env.CURLEC_KEY_ID = "p2_probe_key";
  process.env.CURLEC_KEY_SECRET = "p2_probe_secret";
  process.env.CURLEC_WEBHOOK_SECRET = "p2_probe_webhook";
  await setTestMode("psp.curlec.test_mode", false);

  const { curlecAdapter } = await import("../../src/lib/psp-adapters/curlec");
  const t0 = performance.now();
  let curlecOut: string;
  try {
    await curlecAdapter.fetchPaymentEvidence("pay_probe");
    curlecOut = "unexpected-success";
  } catch (e) {
    curlecOut = `${e.constructor?.name}: ${String((e as Error).message).slice(0, 90)}`;
  }
  const curlecMs = Math.round(performance.now() - t0);
  results.curlec = { abortedInMs: curlecMs, error: curlecOut, passed: curlecMs < 2000 && /unreachable/i.test(curlecOut) };

  // --- EasyParcel transport timeout ---
  process.env.EASYPARCEL_API_BASE = `http://127.0.0.1:${BLACKHOLE_PORT}`;
  process.env.EASYPARCEL_TIMEOUT_MS = "800";
  process.env.EASYPARCEL_API_KEY = "p2_probe_key";
  await setTestMode("easyparcel.test_mode", false);

  const { easyparcelProvider } = await import("../../src/lib/shipping-providers/easyparcel");
  const t1 = performance.now();
  let epOut: string;
  try {
    await easyparcelProvider.quoteRates({
      pickupPostcode: "50000",
      deliveryPostcode: "60000",
      weightGrams: 500,
      itemCount: 1,
    });
    epOut = "unexpected-success";
  } catch (e) {
    epOut = `${e.constructor?.name}: ${String((e as Error).message).slice(0, 90)}`;
  }
  const epMs = Math.round(performance.now() - t1);
  results.easyparcel = { abortedInMs: epMs, error: epOut, passed: epMs < 2000 && /unreachable/i.test(epOut) };
} finally {
  // restore the sandbox test rails + close the black hole
  await setTestMode("psp.curlec.test_mode", true).catch(() => {});
  await setTestMode("easyparcel.test_mode", true).catch(() => {});
  server.close();
  mkdirSync("performance/p2", { recursive: true });
  writeFileSync("performance/p2/provider-timeout.json", JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
  await db.$disconnect();
}
