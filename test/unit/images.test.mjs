import { test } from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { ok, withImages } from "../../dist/util.js";
import { screenTiles, LIGHTHOUSE_SCREEN_HEIGHT } from "../../dist/tools/web.js";
import { cropPixels, renderImageOutputs } from "../../dist/tools/github.js";
import { multiSeedSummary } from "../../dist/tools/crawl.js";

/** A solid test image; no network, no fixtures. */
const solid = (width, height, background = "#3366cc") => sharp({ create: { width, height, channels: 3, background } }).png().toBuffer();

test("withImages sends images as labelled image blocks after the JSON, never inside it", () => {
  const r = ok(withImages({ a: 1 }, [{ label: "screen 1 of 2", data: "AAAA", mimeType: "image/jpeg" }]));
  assert.deepEqual(r.content.map((c) => c.type), ["text", "text", "image"]);
  assert.equal(r.content[0].text, '{"a":1}', "the base64 never lands in the JSON text");
  assert.equal(r.content[1].text, "screen 1 of 2");
  assert.deepEqual(r.content[2], { type: "image", data: "AAAA", mimeType: "image/jpeg" });
  // No images: exactly the old single text block.
  assert.deepEqual(ok(withImages({ a: 1 }, [])).content, [{ type: "text", text: '{"a":1}' }]);
});

test("screenTiles folds a short tail into the last screen instead of a sliver", async () => {
  const h = LIGHTHOUSE_SCREEN_HEIGHT.mobile;
  const one = await screenTiles(await solid(412, h + 25), h, 1, 5);
  assert.equal(one.total, 1);
  assert.equal((await sharp(Buffer.from(one.tiles[0].data, "base64")).metadata()).height, h + 25);
  assert.equal((await screenTiles(await solid(412, h + 300), h, 1, 5)).total, 2, "a real second screen stays separate");
  assert.equal((await screenTiles(await solid(412, 400), h, 1, 5)).total, 1, "short page: one screen");
});

test("screenTiles cuts a full-page capture into screen-high tiles and pages through it", async () => {
  const page = await solid(412, 2000);
  const h = LIGHTHOUSE_SCREEN_HEIGHT.mobile;
  const all = await screenTiles(page, h, 1, 10);
  assert.equal(all.total, Math.ceil(2000 / h));
  assert.deepEqual(all.tiles.map((t) => t.index), [1, 2, 3]);
  const last = await sharp(Buffer.from(all.tiles[2].data, "base64")).metadata();
  assert.deepEqual([last.width, last.height, last.format], [412, 2000 - 2 * h, "jpeg"], "the last tile is only what is left");
  assert.deepEqual((await screenTiles(page, h, 2, 1)).tiles.map((t) => t.index), [2]);
  assert.equal((await screenTiles(page, h, 5, 3)).tiles.length, 0, "past the end: no tiles, no error");
  // Desktop captures are scaled down to keep image tokens in check.
  const wide = await screenTiles(await solid(1350, 940), LIGHTHOUSE_SCREEN_HEIGHT.desktop, 1, 1);
  assert.equal((await sharp(Buffer.from(wide.tiles[0].data, "base64")).metadata()).width, 1024);
});

test("cropPixels turns fractions into a rectangle clamped to the image", () => {
  assert.deepEqual(cropPixels(1000, 800, { left: 0.1, top: 0.5, width: 0.5, height: 0.25 }), { left: 100, top: 400, width: 500, height: 200 });
  assert.deepEqual(cropPixels(1000, 800, { left: 0.8, top: 0.9, width: 0.5, height: 0.5 }), { left: 800, top: 720, width: 200, height: 80 }, "overhang is clamped");
  assert.throws(() => cropPixels(10, 10, { left: 0, top: 0, width: 0.01, height: 0.5 }), /leaves nothing/);
});

test("renderImageOutputs rotates and crops before resizing, and previews only when asked", async () => {
  const src = await solid(1000, 500);
  const rotated = await renderImageOutputs(src, { path: "a.webp", focus: "centre", format: "webp", quality: 80, rotate: 90 });
  assert.deepEqual([rotated.outputs[0].width, rotated.outputs[0].height], [500, 1000], "90° swaps the sides");
  assert.equal(rotated.previews.length, 0, "no preview unless requested");

  const cropped = await renderImageOutputs(src, { path: "a.webp", focus: "centre", format: "webp", quality: 80, crop: { left: 0.5, top: 0, width: 0.5, height: 0.5 }, width: 100, preview: true });
  assert.deepEqual([cropped.outputs[0].width, cropped.outputs[0].height], [100, 50], "crop 500×250, then resized to width 100");
  assert.deepEqual(cropped.previews.map((p) => p.label.split(" ")[0]), ["Result"], "with a crop, only the result is previewed");

  const tilted = await renderImageOutputs(src, { path: "a.webp", focus: "centre", format: "webp", quality: 80, rotate: -8, preview: true });
  assert.ok(tilted.outputs[0].width > 1000, "an odd angle enlarges the canvas");
  assert.deepEqual(tilted.previews.map((p) => p.label.split(" ")[0]), ["Whole", "Result"], "without a crop, the gridded whole image comes first");
  const grid = await sharp(Buffer.from(tilted.previews[0].data, "base64")).metadata();
  assert.ok(Math.max(grid.width, grid.height) <= 800, "previews are capped at 800 px");
});

test("multiSeedSummary finds the words seeds have in common, leaving out the seeds' own words", () => {
  const r = multiSeedSummary([
    { seed: "seo audit", all: ["seo audit free", "seo audit checklist", "seo audit tool"], questions: [] },
    { seed: "seo tools", all: ["seo tools free", "seo tools checklist pdf", "free seo tools online"], questions: [] },
    { seed: "keyword research", all: ["keyword research free", "keyword research online"], questions: [] },
  ]);
  assert.deepEqual(r.shared, [], "no identical suggestions across different seeds");
  assert.deepEqual(r.sharedWords.map((w) => [w.word, w.seeds]), [["free", 3], ["checklist", 2], ["online", 2]]);
  assert.equal(r.sharedWords[0].suggestions, 4, "free appears in four suggestions");
  assert.ok(!r.sharedWords.some((w) => ["seo", "audit", "tools", "keyword", "research"].includes(w.word)), "seed words are excluded");
  assert.ok(!r.sharedWords.some((w) => w.word === "tool"), "\"tool\" is the seed word \"tools\", not a modifier");

  // The question prefixes the tool adds to every seed would otherwise top the list on every call.
  const withPrefixes = [
    { seed: "seo audit", all: ["how seo audit works", "best seo audit free"], questions: [] },
    { seed: "keyword research", all: ["how keyword research works", "best keyword research free"], questions: [] },
  ];
  assert.deepEqual(multiSeedSummary(withPrefixes).sharedWords.map((w) => w.word), ["how", "works", "best", "free"]);
  assert.deepEqual(multiSeedSummary(withPrefixes, ["how", "what", "best"]).sharedWords.map((w) => w.word), ["works", "free"]);
});

test("multiSeedSummary merges seeds and ranks suggestions they share", () => {
  const r = multiSeedSummary([
    { seed: "a", all: ["x", "y", "how z"], questions: ["how z"] },
    { seed: "b", all: ["y", "how z"], questions: ["how z"] },
    { seed: "c", all: ["y"], questions: [] },
  ]);
  assert.equal(r.uniqueSuggestions, 3);
  assert.deepEqual(r.questions, ["how z"]);
  assert.deepEqual(r.shared, [{ suggestion: "y", seeds: 3 }, { suggestion: "how z", seeds: 2 }]);
  assert.deepEqual(r.bySeed.map((s) => s.uniqueSuggestions), [3, 2, 1]);
});
