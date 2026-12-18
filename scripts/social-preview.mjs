/**
 * Render the repository's share image (1280x640) to docs/assets/social-preview.png.
 *   node scripts/social-preview.mjs
 * The image is a page, scripts/social-card.html, drawn with the landing page's own backdrop and typefaces
 * and photographed by headless Chrome (set CHROME_PATH if it is not in the usual place; the fonts come from
 * Google Fonts, so it needs the network). Edit the text in that file, run this, then upload the PNG under
 * Settings → General → Social preview: GitHub has no API for that step.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const W = 1280, H = 640;
const candidates = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);
const chrome = candidates.find((p) => fs.existsSync(p));
if (!chrome) {
  console.error("No Chrome or Chromium found. Set CHROME_PATH to the browser's executable.");
  process.exit(1);
}

const card = new URL("./social-card.html", import.meta.url);
const out = fileURLToPath(new URL("../docs/assets/social-preview.png", import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "social-card-"));
const shot = path.join(tmp, "shot.png");
try {
  // Its own throwaway profile, so it neither touches nor needs a browser that is already open. The
  // virtual-time budget lets the fonts arrive and the backdrop's first frames draw before the shot. Taken
  // at twice the size and scaled down, which gives cleaner letter edges than a 1x screenshot.
  execFileSync(chrome, [
    "--headless=new", `--user-data-dir=${path.join(tmp, "profile")}`, "--no-first-run", "--hide-scrollbars",
    "--force-device-scale-factor=2", `--window-size=${W},${H}`, "--virtual-time-budget=8000",
    "--allow-file-access-from-files", `--screenshot=${shot}`, card.href,
  ], { stdio: ["ignore", "ignore", "pipe"], timeout: 90_000 });
  const meta = await sharp(shot).metadata();
  if (meta.width !== 2 * W || meta.height !== 2 * H) throw new Error(`screenshot is ${meta.width}x${meta.height}, expected ${2 * W}x${2 * H}`);
  // A blank shot means the page never painted: refuse to save it over the good image.
  const { channels } = await sharp(shot).stats();
  if (channels.every((c) => c.max - c.min < 40)) throw new Error("the screenshot is blank; the card did not render");
  // The backdrop's film grain barely compresses as truecolour; a 256-colour palette with dithering keeps
  // the mist smooth at a fraction of the size. GitHub refuses share images over 1 MB, and some chat apps
  // skip previews far smaller than that.
  await sharp(shot).resize(W, H, { kernel: "lanczos3" }).png({ compressionLevel: 9, palette: true, quality: 95, dither: 1 }).toFile(out);
  const bytes = fs.statSync(out).size;
  if (bytes > 1_000_000) throw new Error(`${out} is ${bytes} bytes; GitHub's limit for a share image is 1 MB`);
  console.log(`wrote ${out} (${W}x${H}, ${Math.round(bytes / 1024)} KB)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
