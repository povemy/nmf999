// FINAL clean probe: ONE opaque iframe (the preview-panel signature) at the
// https edge — no contaminant frames. Captures the app document's CSP header,
// every request/response status from the app frame, hydration markers, and
// ALL console output.
import { chromium } from "@playwright/test";

const TARGET = process.env.PROBE_TARGET || "https://localhost:8443/";
const PARENT = process.env.PROBE_PARENT || "http://localhost:3099/";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true });

const events = [];
const consoleAll = [];
const pageErrors = [];
let appDocHeaders = null;
let appDocStatus = null;

page.on("console", (m) => consoleAll.push(`[${m.type()}] ${m.text().slice(0, 160)}`));
page.on("pageerror", (e) => pageErrors.push(String(e).slice(0, 200)));
page.on("response", (r) => {
  const frameUrl = r.frame()?.url() ?? "?";
  if (r.url() === TARGET && !appDocHeaders) {
    appDocStatus = r.status();
    appDocHeaders = {
      csp: r.headers()["content-security-policy"] ?? "(ABSENT)",
      vary: r.headers()["vary"] ?? null,
      location: r.headers()["location"] ?? null,
      "x-middleware-rewrite": r.headers()["x-middleware-rewrite"] ?? null,
    };
  }
  events.push(`${r.status()} ${r.request().method()} ${r.url().slice(0, 110)} [frame=${frameUrl.slice(0, 40)}]`);
});
page.on("requestfailed", (r) =>
  events.push(`FAILED ${r.method()} ${r.url().slice(0, 110)} → ${r.failure()?.errorText} [frame=${r.frame()?.url().slice(0, 40) ?? "?"}]`)
);

await page.goto(PARENT, { waitUntil: "networkidle" });
// Remove the harness's own contaminant iframe, then inject the test iframe.
await page.evaluate((src) => {
  document.getElementById("panel")?.remove();
  const f = document.createElement("iframe");
  f.id = "probe";
  f.setAttribute("sandbox", "allow-scripts allow-forms allow-popups");
  f.style.cssText = "width:1280px;height:820px;border:2px solid red";
  f.src = src;
  document.body.appendChild(f);
}, TARGET);

let fw = null;
for (let i = 0; i < 40 && !fw; i++) {
  await page.waitForTimeout(500);
  fw = page.frames().find((fr) => fr.url().startsWith(new URL(TARGET).origin)) || null;
}
await page.waitForTimeout(8000);

const state = await fw
  .evaluate(() => {
    const main = document.querySelector("main");
    return {
      href: location.href,
      mainTextLength: (main?.textContent ?? "").trim().length,
      mainChildren: main?.children.length ?? 0,
      devClientRan: !!document.querySelector("nextjs-portal"),
      hydratedFab: !!document.querySelector('[data-portal-fab], button[aria-label*="portal switcher" i]'),
      reactRootCommentCount: (main?.innerHTML.match(/<!--/g) ?? []).length,
      apiTimeline: performance
        .getEntriesByType("resource")
        .filter((e) => e.name.includes("/api/"))
        .map((e) => `${e.initiatorType} ${e.name.slice(0, 100)}`),
      chunkTimeline: performance
        .getEntriesByType("resource")
        .filter((e) => /_next\/static\/chunks/.test(e.name))
        .length,
    };
  })
  .catch((e) => ({ EVAL_FAILED: e.message.slice(0, 150) }));

console.log("=== APP DOCUMENT (via edge) ===");
console.log(`status=${appDocStatus}`, JSON.stringify(appDocHeaders, null, 2));
console.log("=== IFRAME STATE ===");
console.log(JSON.stringify(state, null, 2));
console.log("=== ALL REQUESTS (app frame only) ===");
for (const e of events) if (!e.includes("frame=http://localhost:3099") && !e.includes("frame=?")) console.log(e);
console.log("=== PAGE ERRORS ===");
console.log(pageErrors.length ? pageErrors.join("\n") : "(none)");
console.log("=== CONSOLE (all) ===");
console.log([...new Set(consoleAll)].join("\n") || "(none)");

await browser.close();
