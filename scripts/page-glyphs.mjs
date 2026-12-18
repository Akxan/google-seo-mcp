// Which Chinese characters the landing pages set in their two Chinese webfonts. Both faces are stored in
// docs/assets/fonts/ as subsets holding only those characters, so scripts/fetch-fonts.mjs needs the list to
// fetch them, and scripts/sync-readme.mjs needs it to notice when a subset no longer covers the page.
import fs from "node:fs";

const PAGES = ["docs/index.html", "docs/zh/index.html"];
const read = (file) => fs.readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

/** Add the CJK characters in a piece of markup (tags dropped) to a set. */
function cjk(html, into) {
  for (const ch of html.replace(/<[^>]*>/g, "")) if (ch.codePointAt(0) >= 0x2e80) into.add(ch);
}

/** `serif`: characters set in Noto Serif SC. `brush`: characters set in Zhi Mang Xing. Sorted strings. */
export function pageGlyphs() {
  const serif = new Set(), brush = new Set();
  for (const file of PAGES) {
    const page = read(file), body = page.slice(page.indexOf("<body"));
    // The display face on Chinese text: headings, and anything marked .zs.
    for (const [, , inner] of body.matchAll(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/g)) cjk(inner, serif);
    for (const [, , inner] of body.matchAll(/<(\w+)\b[^>]*\bclass="[^"]*\bzs\b[^"]*"[^>]*>([\s\S]*?)<\/\1>/g)) cjk(inner, serif);
    // The brush face: the poem and the seal. Both hold only bare <span>s, so read on until any other tag.
    for (const [, inner] of body.matchAll(/\bclass="(?:[^"]* )?(?:seal|poem-lines)(?: [^"]*)?"[^>]*>((?:<\/?span>|[^<])*)/g)) cjk(inner, brush);
  }
  return { serif: [...serif].sort().join(""), brush: [...brush].sort().join("") };
}

/** The code points that the stylesheet's @font-face rule for `family` says its file holds. */
export function cssCoverage(css, family) {
  const rule = css.match(new RegExp(`@font-face\\s*{[^}]*font-family:\\s*"${family}"[^}]*}`));
  const range = rule && rule[0].match(/unicode-range:\s*([^;]+);/);
  const points = new Set();
  if (range) for (const part of range[1].split(",")) {
    const [a, b = a] = part.trim().replace(/^U\+/i, "").split("-").map((hex) => parseInt(hex, 16));
    for (let c = a; c <= b; c++) points.add(c);
  }
  return points;
}
