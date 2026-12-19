/**
 * Keep tool counts in README.md, README.zh-CN.md, package.json and the landing page (docs/) in sync with
 * test/tools.snap.json, and the runtime versions quoted in the docs in sync with package.json.
 *   node scripts/sync-readme.mjs          # rewrite files
 *   node scripts/sync-readme.mjs --check  # exit 1 if anything is stale (used by `npm test`)
 * Group counts come from toolsetOf() in dist/server.js, so build first.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import { toolsetOf } from "../dist/server.js";
import { cssCoverage, pageGlyphs } from "./page-glyphs.mjs";

const check = process.argv.includes("--check");
const names = JSON.parse(fs.readFileSync(new URL("../test/tools.snap.json", import.meta.url), "utf8"));
const total = names.length;
// Written by test/smoke.mjs from the live tool list; absent before the first smoke run.
const sizeFile = new URL("../test/tools.size.json", import.meta.url);
const size = fs.existsSync(sizeFile) ? JSON.parse(fs.readFileSync(sizeFile, "utf8")) : null;
/** "34169" -> "34k", so the READMEs quote a round figure that still tracks reality. */
const roundK = (n) => `${Math.round(n / 1000)}k`;
const counts = {};
for (const n of names) counts[toolsetOf(n)] = (counts[toolsetOf(n)] ?? 0) + 1;
// The minimum Node.js and the TypeScript major the docs quote. Both drifted before (a badge said 22 and
// TypeScript 5 long after package.json moved on), so every place that states them is rewritten from here.
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const nodeMin = pkg.engines.node.replace(/^[^\d]*/, "");
const tsMajor = pkg.devDependencies.typescript.match(/\d+/)[0];
// The release the landing page describes: the version from package.json and the day it came out from
// CITATION.cff. The release steps change the two together, and nothing used to check the second one.
const cff = fs.readFileSync("CITATION.cff", "utf8");
const released = cff.match(/^date-released: (\d{4}-\d{2}-\d{2})$/m)?.[1];
if (cff.match(/^version: (.+)$/m)?.[1].trim() !== pkg.version || !released) {
  console.error(`CITATION.cff does not match package.json: set version to ${pkg.version} and date-released to the day of that release`);
  process.exit(1);
}
const releasedOn = new Date(`${released}T00:00:00Z`);
const releasedText = {
  en: new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }).format(releasedOn),
  zh: `${releasedOn.getUTCFullYear()} 年 ${releasedOn.getUTCMonth() + 1} 月 ${releasedOn.getUTCDate()} 日`,
};

const groupLabels = {
  "**Search Console**": "gsc",
  "**Google Analytics 4**": "ga4",
  "**Page & site audits**": "web",
  "**GEO**": "geo",
  "**Analysis**": "analysis",
  "**WordPress**": "wordpress",
  "**GitHub**": "github",
  "**Gmail**": "gmail",
  "**Bing Webmaster**": "bing",
};

const edits = [];
function sync(file, fn) {
  const before = fs.readFileSync(file, "utf8");
  const after = fn(before);
  if (after !== before) { edits.push(file); if (!check) fs.writeFileSync(file, after); }
}

/** Token figures quoted in prose: written as "~34k tokens" / "约 3.4 万 token" so one regex keeps them honest. */
function syncTokens(s, zh = false) {
  if (!size) return s;
  return zh
    ? s.replace(/约 [\d.]+ 万 token/g, `约 ${(size.tokens / 10000).toFixed(1)} 万 token`)
    : s.replace(/~?\d+k tokens/g, `${roundK(size.tokens)} tokens`);
}

sync("README.md", (s) => {
  s = s.replace(/\b\d+ tools\b/g, `${total} tools`);
  s = s.replace(/\(\d+ definitions/g, `(${total} definitions`);
  s = syncTokens(s);
  for (const [label, set] of Object.entries(groupLabels)) {
    const re = new RegExp(`\\| ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(\\d+(, optional)?\\) \\|`);
    s = s.replace(re, (m, opt) => `| ${label} (${counts[set] ?? 0}${opt ?? ""}) |`);
  }
  return s.replace(/Node\.js ≥ [\d.]+, TypeScript \d+/, `Node.js ≥ ${nodeMin}, TypeScript ${tsMajor}`);
});
sync("README.zh-CN.md", (s) => syncTokens(s.replace(/\d+ 个工具/g, `${total} 个工具`), true)
  .replace(/需要 Node\.js [\d.]+ 或更高版本/, `需要 Node.js ${nodeMin} 或更高版本`));
sync("CONTRIBUTING.md", (s) => s.replace(/Node\.js [\d.]+ or newer/, `Node.js ${nodeMin} or newer`));
sync("llms.txt", (s) => s.replace(/Node\.js [\d.]+\+/, `Node.js ${nodeMin}+`));
// The landing page (GitHub Pages, served from docs/) repeats the tool count and the minimum Node.js. It also
// lists every tool under its area, shows a count per area and, on the Chinese page, fetches only the glyphs
// its display type uses. All of that is generated here, so none of it can drift from the tool list.
const byArea = {};
for (const n of names) (byArea[toolsetOf(n)] ??= []).push(n);
const pageProblems = [];
const fingerprint = (name) => createHash("sha256").update(fs.readFileSync(new URL(`../docs/assets/${name}`, import.meta.url))).digest("hex").slice(0, 8);
function syncPage(file, s) {
  s = s.replace(/(data-count="([a-z0-9]+)"[^>]*>)\d+(?=<)/g, (m, open, key) => {
    const n = key === "total" ? total : byArea[key]?.length;
    if (n === undefined) { pageProblems.push(`${file}: data-count="${key}" is not a toolset`); return m; }
    return open + n;
  });
  s = s.replace(/(<!--tools:([a-z0-9]+)-->)[\s\S]*?(<!--\/tools-->)/g, (m, open, key, close) => {
    if (!byArea[key]) { pageProblems.push(`${file}: <!--tools:${key}--> is not a toolset`); return m; }
    return open + byArea[key].map((n) => `<li>${n}</li>`).join("") + close;
  });
  for (const key of Object.keys(byArea)) if (key !== "core" && !s.includes(`<!--tools:${key}-->`)) pageProblems.push(`${file}: toolset "${key}" has no area on the page`);
  for (const [, name] of s.matchAll(/data-tool>([^<]+)</g)) if (!names.includes(name)) pageProblems.push(`${file}: "${name}" is not a tool`);
  // Which release the page describes, in its footer and in its JSON-LD (softwareVersion, dateModified).
  s = s.replace(/("softwareVersion": ")[^"]*/g, `$1${pkg.version}`).replace(/("dateModified": ")[^"]*/g, `$1${released}`)
    .replace(/(data-version>)[^<]*/g, `$1${pkg.version}`)
    .replace(/<time datetime="[^"]*" data-released>[^<]*/g, `<time datetime="${released}" data-released>${releasedText[file.includes("/zh/") ? "zh" : "en"]}`);
  if (!s.includes(`data-version>${pkg.version}<`) || !s.includes(`"dateModified": "${released}"`) || !s.includes(` data-released>`)) pageProblems.push(`${file}: the release line (data-version, data-released) or "dateModified" in the JSON-LD is gone, so the page no longer says which release it describes`);
  // No font host: the pages serve their own fonts (scripts/fetch-fonts.mjs), so nothing here may load one.
  if (/fonts\.(?:googleapis|gstatic)\.com/.test(s)) pageProblems.push(`${file}: loads a font from Google Fonts; the fonts are self-hosted in docs/assets/fonts/`);
  // The page's own stylesheet, scripts and fonts carry a fingerprint of their content, so a browser that
  // still has last week's copy fetches the new one as soon as the page changes (GitHub Pages lets it keep
  // files for ten minutes, and new markup running against an old script is a bug nobody can reproduce).
  return s.replace(/((?:\.\.\/)?assets\/((?:site\.css|site\.js|mist\.js)|fonts\/[\w-]+\.woff2))(?:\?v=[0-9a-f]+)?(?=")/g, (m, path, name) => `${path}?v=${fingerprint(name)}`);
}
// The stylesheet first: the fonts it points at get their fingerprints, and the pages then fingerprint it.
sync("docs/assets/site.css", (s) => s.replace(/(fonts\/[\w-]+\.woff2)(?:\?v=[0-9a-f]+)?(?=")/g, (m, path) => `${path}?v=${fingerprint(path)}`));
// Both Chinese faces are stored as subsets. Say so when a heading, the poem or the seal has gained a
// character its subset does not hold: it would show in a fallback face, which is easy to miss by eye.
{
  const css = fs.readFileSync("docs/assets/site.css", "utf8"), { serif, brush } = pageGlyphs();
  for (const [family, text] of [["Noto Serif SC", serif], ["Zhi Mang Xing", brush]]) {
    const held = cssCoverage(css, family);
    const absent = [...text].filter((ch) => !held.has(ch.codePointAt(0)));
    if (absent.length) pageProblems.push(`docs/assets/fonts: the ${family} subset lacks ${absent.join("")}; run: node scripts/fetch-fonts.mjs`);
  }
}
sync("docs/index.html", (s) => syncPage("docs/index.html", s.replace(/\b\d+ tools\b/g, `${total} tools`).replace(/Node\.js [\d.]+ or newer/g, `Node.js ${nodeMin} or newer`)));
sync("docs/zh/index.html", (s) => syncPage("docs/zh/index.html", s.replace(/\d+ 个工具/g, `${total} 个工具`).replace(/需要 Node\.js [\d.]+ 或更高版本/g, `需要 Node.js ${nodeMin} 或更高版本`)));
// The sitemap dates both pages with the same day they show.
sync("docs/sitemap.xml", (s) => s.replace(/<lastmod>[^<]*<\/lastmod>/g, `<lastmod>${released}</lastmod>`));
if (pageProblems.length) {
  for (const problem of pageProblems) console.error(problem);
  process.exit(1);
}
sync("package.json", (s) => s.replace(/\b\d+ tools\b/g, `${total} tools`));

// Every tool must be mentioned by name in both READMEs (the count sync cannot catch a missing row).
const missing = {};
for (const file of ["README.md", "README.zh-CN.md"]) {
  const text = fs.readFileSync(file, "utf8");
  const absent = names.filter((n) => !text.includes("`" + n + "`"));
  if (absent.length) missing[file] = absent;
}
if (Object.keys(missing).length) {
  for (const [file, absent] of Object.entries(missing)) console.error(`${file} does not mention: ${absent.join(", ")}`);
  process.exit(1);
}

// GitHub's repository description is not in the repo, so it drifts silently. package.json's
// description is the single source of truth and is kept in sync above; print the one command
// that pushes it, whenever the tool count changed.
const pkgDescription = JSON.parse(fs.readFileSync("package.json", "utf8")).description;

// A sync that matches nothing changes nothing and reports success, so a reworded sentence would quietly
// drop out of the check. Each place that quotes the runtime must still say it in the synced wording.
const runtimeQuotes = {
  "README.md": `Node.js ≥ ${nodeMin}, TypeScript ${tsMajor}`,
  "README.zh-CN.md": `需要 Node.js ${nodeMin} 或更高版本`,
  "CONTRIBUTING.md": `Node.js ${nodeMin} or newer`,
  "llms.txt": `Node.js ${nodeMin}+`,
  "docs/index.html": `Node.js ${nodeMin} or newer`,
  "docs/zh/index.html": `需要 Node.js ${nodeMin} 或更高版本`,
};
const unquoted = Object.entries(runtimeQuotes).filter(([file, text]) => !fs.readFileSync(file, "utf8").includes(text));
if (unquoted.length && !(check && edits.length)) { // with edits pending in --check, the stale message below says how to fix it
  for (const [file, text] of unquoted) console.error(`${file} no longer says "${text}" (package.json: node ${pkg.engines.node}, typescript ${pkg.devDependencies.typescript})`);
  process.exit(1);
}

// The declared minimum is only true while something runs the tests on it: the workflow's matrix has to list it.
const sameVersion = (a, b) => a.replace(/(\.0)+$/, "") === b.replace(/(\.0)+$/, "");
const matrixNodes = (fs.readFileSync(".github/workflows/deploy.yml", "utf8").match(/^\s*node:\s*\[(.*)\]\s*$/m)?.[1] ?? "").split(",").map((v) => v.replace(/["'\s]/g, ""));
if (!matrixNodes.some((v) => sameVersion(v, nodeMin))) {
  console.error(`.github/workflows/deploy.yml does not run the tests on Node ${nodeMin} (package.json engines: ${pkg.engines.node}); put it in the test job's matrix`);
  process.exit(1);
}

if (check) {
  if (edits.length) { console.error(`docs are stale (${edits.join(", ")}); run: npm run docs:sync`); process.exit(1); }
  console.log(`docs in sync: ${total} tools`, counts);
} else {
  console.log(edits.length ? `updated ${edits.join(", ")}` : "already in sync", `(${total} tools)`, counts);
  if (edits.includes("package.json")) {
    console.log("\npackage.json description changed, so GitHub's repository description is now stale. Apply it with:");
    console.log(`  gh repo edit --description ${JSON.stringify(pkgDescription)}`);
  }
}
