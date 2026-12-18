/**
 * Render the landing page's icon, docs/assets/favicon.svg, to the PNG files the pages link.
 *   node scripts/favicons.mjs      # after changing the SVG
 * Browsers that take SVG use the drawing itself. The PNGs are for the rest: search engines want a square
 * of at least 48 px whose side is a multiple of 48, and iOS wants 180 px with no transparency (it rounds
 * the corners itself and paints transparent ones black), so that copy is a full square.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const dir = new URL("../docs/assets/", import.meta.url);
const at = (file) => fileURLToPath(new URL(file, dir));
const svg = fs.readFileSync(at("favicon.svg"), "utf8");
const render = (source, px, file) => sharp(Buffer.from(source), { density: 72 * (px / 64) * 4 }).resize(px, px).png({ compressionLevel: 9, palette: true }).toFile(at(file));

await render(svg, 96, "favicon-96.png");
await render(svg.replace(/ rx="\d+"/g, ""), 180, "apple-touch-icon.png");
for (const file of ["favicon-96.png", "apple-touch-icon.png"]) {
  const { width, height, hasAlpha } = await sharp(at(file)).metadata();
  console.log(`${file}: ${width}x${height}${hasAlpha ? ", transparent corners" : ""}, ${fs.statSync(at(file)).size} bytes`);
}
