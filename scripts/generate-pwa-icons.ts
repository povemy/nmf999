// ============================================================================
// generate-pwa-icons.ts (G1.2 — GROUNDWORK-ROADMAP.md "PWA baseline")
// ----------------------------------------------------------------------------
// Rasterises public/logo.svg into the full PWA icon set under public/icons/:
//   icon-192.png / icon-512.png        — plain purpose (transparent padding
//                                        around the logo tile)
//   icon-maskable-192/512.png          — full-bleed brand background, logo
//                                        centred inside the 80% safe zone
//                                        (Android adaptive icons crop to any
//                                        mask shape — round, squircle, notch)
//   apple-touch-icon.png (180×180)    — solid background (iOS composites
//                                        its own corner mask and dislikes
//                                        transparency)
//
// Regenerate after any logo change:  bun scripts/generate-pwa-icons.ts
//
// The SVG's CSS `breathe` animation is ignored by librsvg — the paths render
// at full opacity, exactly the rest state of the animation.
// ============================================================================
import { mkdir } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const ROOT = path.resolve(import.meta.dir, "..");
const SRC = path.join(ROOT, "public", "logo.svg");
const OUT_DIR = path.join(ROOT, "public", "icons");

/** Brand tokens (mirror globals.css / the SVG fills). */
const BRAND_DARK = "#2d2d2d"; // the logo tile fill
const BRAND_TEAL = "#004b5c"; // --primary (light mode)

/** Render the logo SVG to a PNG of `size` px (the SVG viewBox is square 30×30). */
function renderLogo(size: number): Promise<Buffer> {
  return sharp(SRC, { density: Math.round((72 * size) / 30) }).resize(size, size).png().toBuffer();
}

async function plainIcon(size: number, file: string): Promise<void> {
  // Transparent canvas; the logo tile centred with 4% breathing room so the
  // dark rounded square never touches the icon edge.
  const inner = Math.round(size * 0.92);
  const logo = await renderLogo(inner);
  await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([{ input: logo, gravity: "center" }])
    .png()
    .toFile(path.join(OUT_DIR, file));
}

async function maskableIcon(size: number, file: string): Promise<void> {
  // Full-bleed solid background (any launcher mask crop stays on-brand);
  // logo confined to the central 76% — safely inside the 80% maskable safe
  // zone even for the most aggressive circular crop.
  const inner = Math.round(size * 0.76);
  const logo = await renderLogo(inner);
  await sharp({
    create: { width: size, height: size, channels: 4, background: BRAND_TEAL },
  })
    .composite([{ input: logo, gravity: "center" }])
    .png()
    .toFile(path.join(OUT_DIR, file));
}

async function appleTouchIcon(size = 180): Promise<void> {
  // iOS: solid background (transparency renders black on older iOS), logo at
  // 78% — Apple applies its own corner radius on top.
  const inner = Math.round(size * 0.78);
  const logo = await renderLogo(inner);
  await sharp({
    create: { width: size, height: size, channels: 4, background: BRAND_DARK },
  })
    .composite([{ input: logo, gravity: "center" }])
    .png()
    .toFile(path.join(OUT_DIR, "apple-touch-icon.png"));
}

const jobs: Promise<void>[] = [
  plainIcon(192, "icon-192.png"),
  plainIcon(512, "icon-512.png"),
  maskableIcon(192, "icon-maskable-192.png"),
  maskableIcon(512, "icon-maskable-512.png"),
  appleTouchIcon(180),
];

await mkdir(OUT_DIR, { recursive: true });
await Promise.all(jobs);
console.log(`[generate-pwa-icons] wrote 5 icons to public/icons/ from ${path.relative(ROOT, SRC)}`);
