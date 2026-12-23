import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { findIn, loadHtml, MAX_HTML_DEPTH, removeAll, textWithoutCode } from "../../dist/html.js";
import { splitBlocks } from "../../dist/tools/geo.js";

const nested = (n, inner = "x") => `<html><body>${"<div>".repeat(n)}${inner}${"</div>".repeat(n)}</body></html>`;

test("loadHtml reads ordinary and deep-but-real pages", () => {
  assert.equal(loadHtml("<title>Hi</title><p>a<p>b").root().find("p").length, 2);
  assert.equal(loadHtml("").root().find("body").length, 1);
  const $ = loadHtml(nested(MAX_HTML_DEPTH - 10, "<p>deep text</p>"));
  assert.equal($("p").text(), "deep text");
  assert.equal($("body").text(), "deep text");
});

test("loadHtml refuses a page nested past the limit, with a reason", () => {
  assert.throws(() => loadHtml(nested(MAX_HTML_DEPTH + 10)), /nests elements more than 1000 levels deep/);
  // The deep branch is found wherever it sits, template contents included.
  assert.throws(() => loadHtml(`<ul>${"<li>a</li>".repeat(50)}</ul>${nested(MAX_HTML_DEPTH + 10)}`), /levels deep/);
  assert.throws(() => loadHtml(`<template>${"<div>".repeat(MAX_HTML_DEPTH + 10)}</template>`), /levels deep/);
});

test("loadHtml does not count siblings as depth", () => {
  assert.equal(loadHtml(`<body>${"<p>a</p>".repeat(MAX_HTML_DEPTH * 5)}</body>`)("p").length, MAX_HTML_DEPTH * 5);
});

test("two low surrogates in a row do not crash the parser (parse5 below 8.1.1 threw RangeError)", () => {
  assert.doesNotThrow(() => loadHtml(`<p>${String.fromCharCode(0xdc00, 0xdc00)}</p>`));
});

test("findIn returns what $root.find returns, in the same order", () => {
  const $ = loadHtml(`<body><nav><a href="/n">n</a><p>out</p></nav>
    <main><h2>A</h2><p>1 <a href="/1">x</a></p><section><p>2</p><div><h3>B</h3><p>3</p><main><p>inner</p></main></div></section></main>
    <main><p>second main</p></main><footer><p>out</p><a href="/f">f</a></footer></body>`);
  const roots = { main: $("main").first(), body: $("body"), section: $("section"), nav: $("nav") };
  for (const [name, $root] of Object.entries(roots)) {
    for (const sel of ["p", "h2, h3", "a[href]", "main", "section p", "table", "nav, footer"]) {
      assert.deepEqual(findIn($, $root, sel).toArray(), $root.find(sel).toArray(), `${name} ${sel}`);
    }
  }
  assert.equal(findIn($, $("table"), "p").length, 0, "an empty root finds nothing");
});

test("findIn follows the tree as it is now, not as it was parsed", () => {
  const $ = loadHtml("<body><nav><p>menu</p></nav><p>text</p></body>");
  removeAll(findIn($, $("body"), "nav"));
  assert.deepEqual(findIn($, $("body"), "p").toArray().map((el) => $(el).text()), ["text"]);
  assert.deepEqual(splitBlocks(loadHtml("<main><h2>Q</h2><nav><p>menu</p></nav><p>Answer.</p></main>")).map((b) => [b.heading, b.text]), [["Q", "Answer."]]);
});

test("removeAll leaves the same document as .remove()", () => {
  const page = `<body><script>1</script>a<nav><p>m</p><script>2</script></nav><p>b<style>s</style>c</p><template><p>t</p></template><script>3</script></body>`;
  for (const sel of ["script, style", "nav, script", "p", "body", "table", "template, nav"]) {
    const [mine, theirs] = [loadHtml(page), loadHtml(page)];
    removeAll(mine(sel));
    theirs(sel).remove();
    assert.equal(mine.html(), theirs.html(), sel);
    assert.equal(mine("p").next().length, theirs("p").next().length, `${sel}: siblings relinked`);
    assert.equal(mine("*").length, theirs("*").length, sel);
  }
});

test("textWithoutCode reads what cloning and removing scripts would", () => {
  const $ = loadHtml(`<div id=a>one <b>two</b><!-- no --><script>x()</script><style>p{}</style> &amp; <p>three<script>y()</script></p></div><script id=s>z()</script>`);
  assert.equal(textWithoutCode($("#a")[0]), $("#a").clone().find("script, style").remove().end().text());
  assert.equal(textWithoutCode($("#s")[0]), $("#s").text(), "the element itself is always read");
});

test("every tool parses pages through loadHtml and avoids the quadratic cheerio calls", () => {
  const dir = new URL("../../src/tools/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const src = readFileSync(new URL(file, dir), "utf8");
    assert.doesNotMatch(src, /cheerio\.load\(/, `${file}: use loadHtml()`);
    assert.doesNotMatch(src, /(\$main|\$body|\broot)\.find\(["'`]/, `${file}: use findIn()`);
    assert.doesNotMatch(src, /\.map\(\((_|_?i), ?\w+\) => [^\n]*\)\.get\(\)/, `${file}: use toArray().map()`);
    assert.doesNotMatch(src, /\.remove\(\)/, `${file}: use removeAll()`);
  }
});
