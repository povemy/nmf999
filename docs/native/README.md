# NOMOFEE Native Shell (G5) — Capacitor Android/iOS Runbook

> The native apps wrap the SAME single-route SPA as the web app (static export,
> G3 `BUILD_TARGET=static`) and talk to the LIVE webhost API over HTTPS.
> ~95% of the UI is reused untouched; the shell differences are env-driven
> (`NEXT_PUBLIC_APP_VARIANT=native` — Bearer/localStorage auth transport, no
> service worker, no portal-switcher chrome, hardware Back, status bar, splash).
>
> Companion docs: `docs/native/store-prep.md` (submission) · `GROUNDWORK-ROADMAP.md` §4 G5.

## Layout (single-package Capacitor project)

| Path | What |
|---|---|
| `capacitor.config.ts` | appId `io.nomofee.app` (PLACEHOLDER — see store-prep), webDir `out/`, `androidScheme: "https"` (determines the Android CORS origin), splash config |
| `android/`, `ios/` | Native platform projects (TRACKED source — manifest/icons live here; build output is gitignored) |
| `out/` | Static export target (gitignored; produced by `bun run build:native`) |
| `scripts/build-native.ts` | Validated native build wrapper (reads `.env.native`, pins variant+native static) |
| `.env.native` / `.env.native.example` | Build-time endpoints — LIVE API/WS URLs, kept OUT of `.env` (web/server builds stay same-origin) |
| `scripts/generate-native-icons.ts` | Rasterises `public/logo.svg` → Android mipmaps (legacy + adaptive) + iOS 1024 icon |
| `native-assets/splash-master.png` | AI-generated splash artwork master (brand dark `#0b2229`, golden bag line-art, NOMOFEE wordmark, cyan glow, subtle dimmed Malaysian-flag crescent/star double-exposure watermark) |
| `scripts/generate-native-splash.ts` | Rasterises the splash master → all 11 Android `drawable*/splash.png` slots (portrait cover-crop, landscape letterbox) + the 3 iOS `Splash.imageset` files (2732² letterbox) |
| `src/lib/native/back-event.ts` | Capacitor-free hardware-back bridge (DOM event + `nomofee*` history-sentinel convention) |
| `src/lib/native/shell.ts` | Native glue: hardware Back chain, status-bar theme sync, splash hide — ALL plugin imports dynamic (web variant never downloads them) |

## Prerequisites

- **Repo + bun** as on the webhost dev machine.
- **Android**: Android Studio (latest stable), JDK 17+ (bundled with recent Studio), Android SDK via Studio. The repo's `android/` opens directly: `studio android/` or File → Open.
- **iOS**: a macOS machine with Xcode 15+ and CocoaPods (`sudo gem install cocoapods` or `brew install cocoapods`). `ios/App/` opens in Xcode.
- The **LIVE webhost must be reachable over HTTPS** (the shell only talks to TLS endpoints — validated by the build script).

## Build loop (web bundle → native app)

```bash
# 1. One-time: fill the native endpoints (API + chat hub on your domain)
cp .env.native.example .env.native
$EDITOR .env.native          # NEXT_PUBLIC_API_BASE_URL / NEXT_PUBLIC_WS_URL

# 2. Build the static SPA in the NATIVE variant → out/
bun run build:native         # == scripts/build-native.ts (validates shape first)

# 3. Copy out/ into android/ + ios/ and register the Capacitor plugins
bunx cap sync                # == bun run native:sync

# 4. Run/build on device
# Android:
studio android/              # Run ▶ on emulator/device · Build → Generate Signed Bundle for release
# iOS:
open ios/App/App.xcworkspace # scheme "App", Run ▶ on simulator · Signing in Targets → App
```

Repeat 2→3 after every web change (sync is fast). Native-only changes (icons,
manifest, signing) skip steps 1–3.

## One-time CORS wiring (launch day — REQUIRED)

The shell's WebView origins are **cross-origin** to your API. Add BOTH origins:

- **Next.js app env** (`CORS_ALLOWED_ORIGINS`): `capacitor://localhost,https://localhost`
  → the G0.4 allowlist in `src/proxy.ts` answers preflights + reflects CORS for them.
- **Chat hub env** (`CHAT_CORS_ALLOWED_ORIGINS`): the same two entries
  (socket.io handshake; see `mini-services/chat-service/README.md`).
- Android origin is `https://localhost` (pinned by `capacitor.config.ts`
  `server.androidScheme: "https"`); iOS origin is `capacitor://localhost` (always).

Without this, every login/cart/chat request dies in preflight with a CORS error
— the first thing to check when the shell boots but nothing loads.

## What the shell changes (vs the web build)

| Concern | Web variant | Native variant |
|---|---|---|
| API base | same-origin (relative) | `NEXT_PUBLIC_API_BASE_URL` (absolute https) |
| Auth transport | cookie + Bearer bridge + marker | **Bearer/localStorage only** (`session-client.ts` G3.3 — WebView cookies can't reach the API origin) |
| Chat socket | same-origin gateway form | `NEXT_PUBLIC_WS_URL` (wss/https to the hub) |
| Service worker | registered (G1 PWA) | **skipped** (bundled locally; SW is a browser concern) |
| Portal switcher FAB | visible (demo chrome) | hidden (native app = shopper experience) |
| Hardware Back | n/a (browser Back) | global handler (below) |
| Status bar / splash | n/a | theme-synced via `@capacitor/status-bar`, auto-hide splash |

## Hardware Back behavior (G5.3 — the generalized C2.x pattern)

Priority chain in `src/lib/native/shell.ts`:

1. **App-level consumption** — a component listening on `NATIVE_BACK_EVENT` calls
   `preventDefault()`: today the ShopperShell (cart drawer close → view-stack step-back).
2. **History sentinels** — the current history entry carries any state key starting
   with `nomofee` (`nomofeeAuthModal`, `nomofeeCheckoutPhase`, …): the glue pops it via
   `window.history.back()` and the EXISTING popstate handlers close the dialog / step
   the checkout phase. New dialogs get hardware-back for free by adopting the naming
   convention in their `pushState` call — zero new glue code.
3. **Root** — double-press-to-exit (2.5 s window, toast prompt, then `App.exitApp()`).

## Sandbox verification performed (2026-11-13)

- Capacitor v8.6.0 installed; `cap add android` + `cap add ios` scaffolded from the
  committed `capacitor.config.ts`; plugin sync green.
- Splash artwork generated + distributed (2026-11-20): `native-assets/splash-master.png`
  (768×1344) → 11 Android splash drawables + 3 iOS imageset files via
  `bun scripts/generate-native-splash.ts`; `capacitor.config.ts` splash block tuned
  (2 s auto-hide fallback, `splashImmersive: true`, artwork-matched `#0b2229`);
  `shell.ts` status bar pinned to the splash brand dark during boot, flipping to the
  live theme at the splash-hide transition. All slot dimensions verified.
- `capacitor.config.ts` inside the CI type-gate scope (`tsconfig.ci.json` — the §9.6
  root-config lesson applied).
- Native glue + back bridge type-checked (0 errors, umbrella), linted, web golden paths
  re-verified via the :81 gateway (web variant untouched — dynamic plugin imports never load).
- Icon script executed: 15 Android mipmaps + adaptive background color + iOS 1024 icon written.
- `scripts/build-native.ts` shape-validates `.env.native` (not executed in-sandbox —
  builds are disallowed here; first real run belongs on the operator machine, ~2 min).

## NOT verifiable in the sandbox (operator checklist)

- `bun run build:native` end-to-end (needs a real build — then `out/index.html` exists).
- Android Studio / Xcode device runs — the G5 acceptance: **login → browse PDP →
  add to cart → checkout → chat, all against the remote API** (see store-prep §6).
- Live-host WSS chat from the native WebView (hub CORS entries present, but the
  sandbox hub runs loopback-only).
- iOS builds REQUIRE macOS — no way around this anywhere except a Mac.
