// ============================================================================
// generate-native-icons.ts (G5.5 — GROUNDWORK-ROADMAP.md store prep)
// ----------------------------------------------------------------------------
// Rasterises public/logo.svg into the NATIVE launcher icons (same technique
// as scripts/generate-pwa-icons.ts — librsvg via sharp, animations ignored):
//
//   ANDROID
//     • mipmap-{mdpi…xxxhdpi}/ic_launcher.png + ic_launcher_round.png
//       (48/72/96/144/192) — full-bleed brand-teal background, logo centred
//       at 76% (inside the legacy circular-crop safe zone).
//     • mipmap-*/ic_launcher_foreground.png (108/162/216/324/432) — the
//       ADAPTIVE icon foreground layer: TRANSPARENT canvas, logo at 60% of
//       the 108dp canvas (inside the 66dp adaptive safe zone — launchers
//       crop up to ~33% of the canvas edge).
//     • values/ic_launcher_background.xml — rewritten to the brand teal
//       (template ships #FFFFFF).
//     The anydpi-v26 adaptive XML and the round/legacy mipmap filenames are
//     already wired by the Capacitor template — this script only replaces
//     the raster + color CONTENT, never the manifest structure.
//
//   iOS
//     • ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png —
//       the modern single-size 1024×1024 icon (Contents.json already declares
//       exactly this filename — Xcode 14+ accepts one universal size; iOS
//       composites the corner mask itself, so NO transparency: solid dark
//       brand background like apple-touch-icon).
//
// Run once (and after any logo change):
//   bun scripts/generate-native-icons.ts
// Then visually verify on a device/emulator — see docs/native/README.md.
// ============================================================================
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const ROOT = path.resolve(import.meta.dir, "..");
const SRC = path.join(ROOT, "public", "logo.svg");

/** Brand tokens (mirror scripts/generate-pwa-icons.ts / globals.css). */
const BRAND_DARK = "#2d2d2d"; // the logo tile fill
const BRAND_TEAL = "#004b5c"; // --primary (light mode)

/** Render the logo SVG to a square PNG of `size` px (viewBox 30×30). */
function renderLogo(size: number): Promise<Buffer> {
  return sharp(SRC, { density: Math.round((72 * size) / 30) }).resize(size, size).png().toBuffer();
}

/** Compose the logo at `ratio` of a `size`² canvas onto a background. */
async function composeIcon(
  size: number,
  ratio: number,
  background: string | { r: number; g: number; b: number; alpha: number },
  file: string
): Promise<void> {
  const inner = Math.round(size * ratio);
  const logo = await renderLogo(inner);
  await sharp({
    create: { width: size, height: size, channels: 4, background },
  })
    .composite([{ input: logo, gravity: "center" }])
    .png()
    .toFile(file);
}

// ---- Android densities (dpi multiplier × 48dp legacy / 108dp adaptive) ------
const DENSITIES = [
  { name: "mdpi", legacy: 48, adaptive: 108 },
  { name: "hdpi", legacy: 72, adaptive: 162 },
  { name: "xhdpi", legacy: 96, adaptive: 216 },
  { name: "xxhdpi", legacy: 144, adaptive: 324 },
  { name: "xxxhdpi", legacy: 192, adaptive: 432 },
] as const;

const jobs: Promise<void>[] = [];
for (const d of DENSITIES) {
  const dir = path.join(ROOT, "android", "app", "src", "main", "res", `mipmap-${d.name}`);
  await mkdir(dir, { recursive: true });
  // Legacy (+round) launcher: full-bleed teal, logo at 76% (safe under any
  // circular crop applied by older launchers).
  jobs.push(composeIcon(d.legacy, 0.76, BRAND_TEAL, path.join(dir, "ic_launcher.png")));
  jobs.push(composeIcon(d.legacy, 0.76, BRAND_TEAL, path.join(dir, "ic_launcher_round.png")));
  // Adaptive foreground: transparent canvas, logo at 60% (66/108dp safe zone).
  jobs.push(
    composeIcon(
      d.adaptive,
      0.6,
      { r: 0, g: 0, b: 0, alpha: 0 },
      path.join(dir, "ic_launcher_foreground.png")
    )
  );
}

// ---- Android adaptive background color (template ships #FFFFFF) ------------
const bgColorXml = `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">${BRAND_TEAL}</color>
</resources>
`;

// ---- iOS single-size 1024 icon (dark solid bg — no transparency) -----------
const iosIconDir = path.join(ROOT, "ios", "App", "App", "Assets.xcassets", "AppIcon.appiconset");
await mkdir(iosIconDir, { recursive: true });
jobs.push(composeIcon(1024, 0.78, BRAND_DARK, path.join(iosIconDir, "AppIcon-512@2x.png")));

await Promise.all(jobs);
await writeFile(
  path.join(ROOT, "android", "app", "src", "main", "res", "values", "ic_launcher_background.xml"),
  bgColorXml,
  "utf-8"
);

console.log(
  `[generate-native-icons] wrote ${DENSITIES.length * 3} Android mipmaps + adaptive bg color + iOS 1024 icon from ${path.relative(ROOT, SRC)}`
);
