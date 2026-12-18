/**
 * Keep tool counts in README.md, README.zh-CN.md, package.json and the landing page (docs/) in sync with
 * test/tools.snap.json, and the runtime versions quoted in the docs in sync with package.json.
 *   node scripts/sync-readme.mjs          # rewrite files
 *   node scripts/sync-readme.mjs --check  # exit 1 if anything is stale (used by `npm test`)
 * Group counts come from toolsetOf() in dist/server.js, so build first.
 */
import fs from "node:fs";
import { toolsetOf } from "../dist/server.js";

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
    const re = new RegExp(`\\| ${label.replace(/[*&]/g, "\\$&")} \\(\\d+(, optional)?\\) \\|`);
    s = s.replace(re, (m, opt) => `| ${label} (${counts[set] ?? 0}${opt ?? ""}) |`);
  }
  return s.replace(/Node\.js ≥ [\d.]+, TypeScript \d+/, `Node.js ≥ ${nodeMin}, TypeScript ${tsMajor}`);
});
sync("README.zh-CN.md", (s) => syncTokens(s.replace(/\d+ 个工具/g, `${total} 个工具`), true)
  .replace(/需要 Node\.js [\d.]+ 或更高版本/, `需要 Node.js ${nodeMin} 或更高版本`));
sync("CONTRIBUTING.md", (s) => s.replace(/Node\.js [\d.]+ or newer/, `Node.js ${nodeMin} or newer`));
sync("llms.txt", (s) => s.replace(/Node\.js [\d.]+\+/, `Node.js ${nodeMin}+`));
// The landing page (GitHub Pages, served from docs/) repeats the tool count and the minimum Node.js.
sync("docs/index.html", (s) => s.replace(/\b\d+ tools\b/g, `${total} tools`).replace(/Node\.js [\d.]+ or newer/g, `Node.js ${nodeMin} or newer`));
sync("docs/zh/index.html", (s) => s.replace(/\d+ 个工具/g, `${total} 个工具`).replace(/需要 Node\.js [\d.]+ 或更高版本/g, `需要 Node.js ${nodeMin} 或更高版本`));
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
