/**
 * Fetch the landing page's typefaces into docs/assets/fonts/ and write their @font-face rules into
 * docs/assets/site.css, between the two "fonts" markers.
 *   node scripts/fetch-fonts.mjs
 * The pages serve their own fonts, so a visitor's browser never has to reach a font host (which is slow or
 * unreachable from some networks). The files come from Google Fonts, already cut to size: Fraunces as its
 * Latin subset, upright and italic, with all four axes; the two Chinese faces as subsets holding only the
 * characters the pages set in them. Run this again when a Chinese heading, the poem or the seal changes:
 * `npm test` fails and names the missing characters when a subset no longer covers the page. This is the
 * one script here that needs the network. Licences: docs/assets/fonts/OFL.txt.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { pageGlyphs } from "./page-glyphs.mjs";

// Asked as a current browser, so the answer is woff2 with the variable axes intact.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const API = "https://fonts.googleapis.com/css2?";
const { serif, brush } = pageGlyphs();
const WANT = [
  { file: "fraunces.woff2", family: "Fraunces", query: "family=Fraunces:opsz,wght,SOFT,WONK@9..144,100..900,0..100,0..1", subset: "latin" },
  { file: "fraunces-italic.woff2", family: "Fraunces", query: "family=Fraunces:ital,opsz,wght,SOFT,WONK@1,9..144,100..900,0..100,0..1", subset: "latin" },
  { file: "zhi-mang-xing.woff2", family: "Zhi Mang Xing", query: `family=Zhi+Mang+Xing&text=${encodeURIComponent(brush)}`, text: brush },
  { file: "noto-serif-sc.woff2", family: "Noto Serif SC", query: `family=Noto+Serif+SC:wght@200..900&text=${encodeURIComponent(serif)}`, text: serif },
];

const dir = new URL("../docs/assets/fonts/", import.meta.url);
const sheet = new URL("../docs/assets/site.css", import.meta.url);
fs.mkdirSync(dir, { recursive: true });

async function get(url) {
  const res = await fetch(url, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${res.status} for ${url.slice(0, 90)}`);
  return res;
}

const rules = [];
for (const want of WANT) {
  const css = await (await get(API + want.query)).text();
  // One block per script subset, each introduced by a comment naming it; a text= request returns just one.
  const blocks = [...css.matchAll(/(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*{([^}]*)}/g)].map(([, subset, body]) => ({ subset, body }));
  const block = want.subset ? blocks.find((b) => b.subset === want.subset) : blocks[0];
  if (!block) throw new Error(`${want.family}: no ${want.subset ?? "font"} block in Google's answer`);
  const field = (name) => (block.body.match(new RegExp(`${name}:\\s*([^;]+);`)) || [])[1]?.trim();
  const src = (block.body.match(/url\(([^)]+)\)\s*format\(['"]woff2['"]\)/) || [])[1];
  const range = field("unicode-range");
  if (!src || !range) throw new Error(`${want.family}: Google's answer has no woff2 source or no unicode-range`);
  const bytes = Buffer.from(await (await get(src)).arrayBuffer());
  if (bytes.subarray(0, 4).toString("latin1") !== "wOF2") throw new Error(`${want.family}: the download is not a woff2 file`);
  if (want.text) {
    // Google leaves out of the range any character the typeface does not have.
    const held = new Set();
    for (const part of range.split(",")) {
      const [a, b = a] = part.trim().replace(/^U\+/i, "").split("-").map((hex) => parseInt(hex, 16));
      for (let c = a; c <= b; c++) held.add(c);
    }
    const missing = [...want.text].filter((ch) => !held.has(ch.codePointAt(0)));
    if (missing.length) console.warn(`${want.family} has no glyph for: ${missing.join(" ")} (those will show in a fallback face)`);
  }
  fs.writeFileSync(new URL(want.file, dir), bytes);
  rules.push(`@font-face { font-family: "${want.family}"; font-style: ${field("font-style")}; font-weight: ${field("font-weight")}; font-display: swap; src: url("fonts/${want.file}") format("woff2"); unicode-range: ${range.toUpperCase().replace(/\s+/g, " ")}; }`);
  console.log(`${want.file}  ${(bytes.length / 1024).toFixed(1)} KB${want.text ? `  (${[...want.text].length} characters)` : ""}`);
}

const before = fs.readFileSync(sheet, "utf8");
const marked = /(\/\* fonts:start[^*]*\*\/\n)[\s\S]*?(\/\* fonts:end \*\/)/;
if (!marked.test(before)) throw new Error("docs/assets/site.css has lost its /* fonts:start */ ... /* fonts:end */ markers");
fs.writeFileSync(sheet, before.replace(marked, (m, open, close) => open + rules.join("\n") + "\n" + close));

// The stylesheet changed, and so did the files it points at: stamp the fingerprints the pages load them by.
execFileSync(process.execPath, [fileURLToPath(new URL("./sync-readme.mjs", import.meta.url))], { stdio: ["ignore", "ignore", "inherit"], cwd: fileURLToPath(new URL("..", import.meta.url)) });
console.log("wrote the @font-face rules into docs/assets/site.css and re-stamped the pages");
