// ============================================================================
// generate-native-splash.ts (G5.4 — GROUNDWORK-ROADMAP.md native shell polish)
// ----------------------------------------------------------------------------
// Distributes the MASTER splash artwork (native-assets/splash-master.png —
// AI-generated 768×1344 portrait: brand dark #0b2229 field, golden line-art
// shopping bag, white NOMOFEE wordmark, cyan #00a8c6 glow, and a subtle dimmed
// double-exposure Malaysian-flag crescent/star watermark) into every native
// splash slot the Capacitor template consumes:
//
//   ANDROID  android/app/src/main/res/
//     • drawable/splash.png                    — base (landscape ratio)
//     • drawable-port-{mdpi…xxxhdpi}/splash.png — portrait densities
//     • drawable-land-{mdpi…xxxhdpi}/splash.png — landscape densities
//     (The AppTheme.NoActionBarLaunch style + the SplashScreen plugin both
//     reference these drawables — this script only replaces raster CONTENT,
//     never the template wiring, mirroring generate-native-icons.ts.)
//
//   iOS      ios/App/App/Assets.xcassets/Splash.imageset/
//     • splash-2732x2732{,-1,-2}.png — the Contents.json-declared 1x/2x/3x
//       files (template ships 2732×2732 squares).
//
// SCALING POLICY (why cover vs letterbox per slot):
//   • PORTRAIT slots: aspect ratios (0.56–0.67) sit close to the master's
//     0.571 → COVER-crop loses ≤ ~12 % height at the worst (2:3 legacy
//     slots); edge glow/watermark bleed is the intended sacrifice.
//   • LANDSCAPE + iOS-square slots: cover-cropping a PORTRAIT master would
//     destroy the icon/wordmark band → LETTERBOX instead: the art is
//     contained, centred, and padded with the EXACT brand dark #0b2229.
//     The artwork's own field is the same family, so the seam reads as
//     intentional framing (and iOS aspect-fit/aspect-fill BOTH look right).
//
// Run after replacing the master (or once after generating it):
//   bun scripts/generate-native-splash.ts
// Then visually verify on emulator/simulator — docs/native/README.md.
// ============================================================================
import { mkdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const ROOT = path.resolve(import.meta.dir, "..");
const SRC = path.join(ROOT, "native-assets", "splash-master.png");

/** Brand tokens (mirror capacitor.config.ts SplashScreen.backgroundColor). */
const BRAND_DARK = "#0b2229";

// ---- Android slot table (exact Capacitor template dimensions) ----------------
const RES = path.join(ROOT, "android", "app", "src", "main", "res");
const PORTRAIT: Array<[name: string, w: number, h: number]> = [
  ["mdpi", 320, 480],
  ["hdpi", 480, 800],
  ["xhdpi", 720, 1280],
  ["xxhdpi", 960, 1600],
  ["xxxhdpi", 1280, 1920],
];
const LANDSCAPE: Array<[name: string, w: number, h: number]> = [
  ["mdpi", 480, 320],
  ["hdpi", 800, 480],
  ["xhdpi", 1280, 720],
  ["xxhdpi", 1600, 960],
  ["xxxhdpi", 1920, 1280],
];
const BASE = { w: 480, h: 320 } as const; // res/drawable/splash.png

const IOS_SET = path.join(ROOT, "ios", "App", "App", "Assets.xcassets", "Splash.imageset");
const IOS_SIZE = 2732; // template ships 2732×2732 for 1x/2x/3x alike

/** Cover-crop the master into a w×h slot (portrait densities). */
function coverSlot(w: number, h: number, file: string): Promise<void> {
  return sharp(SRC)
    .resize(w, h, { fit: "cover", position: "centre" })
    .png()
    .toFile(file);
}

/** Contain the master on an exact-brand-dark w×h canvas (land + iOS). */
async function letterboxSlot(w: number, h: number, file: string): Promise<void> {
  const art = await sharp(SRC).resize(w, h, { fit: "contain" }).png().toBuffer();
  await sharp({
    create: { width: w, height: h, channels: 4, background: BRAND_DARK },
  })
    .composite([{ input: art, gravity: "center" }])
    .png()
    .toFile(file);
}

const jobs: Array<Promise<void>> = [];

// ---- Android: base + portrait (cover) ----------------------------------------
jobs.push(coverSlot(BASE.w, BASE.h, path.join(RES, "drawable", "splash.png")));
for (const [name, w, h] of PORTRAIT) {
  const dir = path.join(RES, `drawable-port-${name}`);
  await mkdir(dir, { recursive: true });
  jobs.push(coverSlot(w, h, path.join(dir, "splash.png")));
}

// ---- Android: landscape (letterbox — never crop the portrait art band) -----
for (const [name, w, h] of LANDSCAPE) {
  const dir = path.join(RES, `drawable-land-${name}`);
  await mkdir(dir, { recursive: true });
  jobs.push(letterboxSlot(w, h, path.join(dir, "splash.png")));
}

// ---- iOS: the Contents.json-declared square triplet (letterbox) -------------
await mkdir(IOS_SET, { recursive: true });
for (const suffix of ["", "-1", "-2"]) {
  jobs.push(letterboxSlot(IOS_SIZE, IOS_SIZE, path.join(IOS_SET, `splash-2732x2732${suffix}.png`)));
}

await Promise.all(jobs);

console.log(
  `[generate-native-splash] wrote ${1 + PORTRAIT.length + LANDSCAPE.length} Android splash drawables + ${3} iOS imageset files from ${path.relative(ROOT, SRC)}`
);
