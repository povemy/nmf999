import AppRoot from "@/components/app-root";

// NOTE (G6.9 — static homepage delivery): this page is deliberately STATIC —
// no dynamic APIs (no searchParams/cookies/headers awaits). The G6.8 episode
// proved that awaiting searchParams here forces EVERY normal load through the
// dynamic streaming path (Cache-Control: no-store + Transfer-Encoding: chunked
// shell-then-flush), which the platform preview edge can hold the tail of:
// hydration then never starts, the SSR shell paints header/footer, the middle
// stays skeleton — the recurring "blank homepage, only header and footer".
// The old v2.2 build (plain static Page) served a COMPLETE document through
// the same preview chain and loaded instantly. The dev-only ?_smstall=1
// server-side stall hook was removed with the await: it required paying
// dynamic streaming on every real visitor's load to keep a test-only hook.
// Watchdog E2E can reproduce document stalls through the write-recovery fetch
// path / chunk-class probes instead. Do NOT reintroduce dynamic APIs on this
// route without weighing the preview-edge stream-tail stall (see the G6.8
// notes in layout.tsx).
export default function Page() {
  return <AppRoot />;
}
