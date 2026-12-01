// FAITHFUL simulated platform edge: a raw TLS-terminating TCP tunnel to the
// sandbox gateway (Caddy :81). Unlike a fetch-based relay, this forwards the
// browser's BYTES unmodified — Host header preserved exactly as sent,
// WebSocket upgrades relayed byte-perfect (the platform edge relays wss for
// chat, so /_next/hmr must work here too). Caddy then forces
// X-Forwarded-Proto to "http" ({scheme} of its plain-HTTP listener) — the
// exact condition the real preview panel creates.
import { createServer as tlsCreateServer } from "node:tls";
import { connect as tcpConnect } from "node:net";

const PORT = 8443;
const UPSTREAM_PORT = 81;

const server = tlsCreateServer(
  {
    cert: await Bun.file("scripts/tmp/edge-cert.pem").text(),
    key: await Bun.file("scripts/tmp/edge-key.pem").text(),
  },
  (client) => {
    const upstream = tcpConnect(UPSTREAM_PORT, "localhost");
    client.pipe(upstream);
    upstream.pipe(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.end());
    upstream.on("close", () => client.end());
  }
);
server.listen(PORT, () => console.log(`raw TLS edge on :${PORT} → 127.0.0.1:${UPSTREAM_PORT} (bytes unmodified)`));
