// Neutral harness parent (no CSP of its own) — serves one page that embeds the
// app URL in an OPAQUE sandbox iframe (the preview-panel signature).
const PORT = 3099;
const APP = process.env.PROBE_APP_URL || "http://localhost:81/";
const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>opaque-panel-harness</title></head>
<body style="margin:0">
<h3>opaque sandbox harness (parent origin: same host, different port)</h3>
<iframe id="panel" sandbox="allow-scripts allow-forms allow-popups"
  src="${APP}" style="width:1280px;height:820px;border:2px solid red"></iframe>
</body></html>`;
Bun.serve({
  port: PORT,
  fetch: () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
});
console.log("harness ready on :" + PORT + " embedding " + APP);
