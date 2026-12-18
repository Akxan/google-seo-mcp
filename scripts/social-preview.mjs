/**
 * Render the repository's share image (1280x640) to docs/assets/social-preview.png.
 *   node scripts/social-preview.mjs
 * Edit the text below when the one-line positioning, the clients or the integrations change, run it,
 * then upload the PNG under Settings → General → Social preview: GitHub has no API for that step.
 * It carries no tool count on purpose, so it does not go stale with every release.
 */
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const TITLE = "google-seo-mcp";
const SUBTITLE = "SEO & GEO MCP server for AI agents";
const CLIENTS = "Claude Code · ChatGPT · Cursor · Codex · Gemini CLI · any MCP client";
const TAGLINE = "Diagnose and fix technical SEO and AI-search visibility in one conversation.";
const CHIPS = ["Search Console", "GA4", "Bing Webmaster", "PageSpeed · CrUX", "Schema.org", "llms.txt", "AI crawlers", "WordPress", "GitHub"];
const FOOTER = "github.com/Akxan/google-seo-mcp · MIT";

const W = 1280, H = 640, LEFT = 80, RIGHT = 1200;
const FONT = "Helvetica, Arial, sans-serif";
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const text = (s, x, y, size, fill, extra = "") => `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="${fill}" ${extra}>${esc(s)}</text>`;

/** SVG has no layout, so a chip's width comes from rendering its label alone and trimming the result. */
async function textWidth(s, size) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="120"><rect width="1600" height="120" fill="#000"/>${text(s, 40, 80, size, "#fff")}</svg>`;
  return (await sharp(Buffer.from(svg)).trim({ threshold: 40 }).toBuffer({ resolveWithObject: true })).info.width;
}

const CHIP = { size: 22, pad: 27, height: 46, gap: 13, rowGap: 16, top: 469 };
let x = LEFT, y = CHIP.top, chips = "";
for (const label of CHIPS) {
  const w = (await textWidth(label, CHIP.size)) + 2 * CHIP.pad;
  if (x + w > RIGHT) { x = LEFT; y += CHIP.height + CHIP.rowGap; }
  chips += `<rect x="${x}" y="${y}" width="${w}" height="${CHIP.height}" rx="${CHIP.height / 2}" fill="#1e293b" stroke="#334155"/>`
    + text(label, x + w / 2, y + 30, CHIP.size, "#cbd5e1", 'text-anchor="middle"');
  x += w + CHIP.gap;
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0b1220"/><stop offset="1" stop-color="#111c33"/></linearGradient>
  <linearGradient id="bar" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#22d3ee"/><stop offset="1" stop-color="#a78bfa"/></linearGradient>
</defs>
<rect width="${W}" height="${H}" fill="url(#bg)"/>
<rect x="${LEFT}" y="96" width="120" height="8" rx="4" fill="url(#bar)"/>
${text(TITLE, LEFT, 190, 78, "#f8fafc", 'font-weight="700"')}
${text(SUBTITLE, LEFT, 262, 36, "#e2e8f0")}
${text(CLIENTS, LEFT, 317, 28, "#94a3b8")}
${text(TAGLINE, LEFT, 403, 25, "#94a3b8")}
${chips}
${text(FOOTER, RIGHT, 605, 22, "#64748b", 'text-anchor="end"')}
</svg>`;

const out = fileURLToPath(new URL("../docs/assets/social-preview.png", import.meta.url));
const info = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(out);
console.log(`wrote docs/assets/social-preview.png (${info.width}x${info.height}, ${Math.round(info.size / 1024)} KB)`);
