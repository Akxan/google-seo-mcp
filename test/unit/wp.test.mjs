import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_POSTS_PER_READ, postMetaFrom, readPostsPhp, seoMetaUpdates, shapePost } from "../../dist/tools/wp.js";

test("postMetaFrom reads Yoast fields and the featured image from raw meta", () => {
  const m = postMetaFrom(new Map(Object.entries({
    _yoast_wpseo_title: "Title", _yoast_wpseo_metadesc: "Desc", "_yoast_wpseo_meta-robots-noindex": "2",
    "_yoast_wpseo_meta-robots-adv": "noarchive, nosnippet", _yoast_wpseo_primary_category: "7", _thumbnail_id: "911",
  })));
  assert.equal(m.yoast.seoTitle, "Title");
  assert.equal(m.yoast.metaDescription, "Desc");
  assert.equal(m.yoast.noindex, false, "Yoast stores 2 for an explicit index");
  assert.deepEqual(m.yoast.robotsAdvanced, ["noarchive", "nosnippet"]);
  assert.equal(m.yoast.primaryCategory, 7);
  assert.equal(m.featuredMediaId, 911);
  const none = postMetaFrom(new Map());
  assert.deepEqual([none.yoast.seoTitle, none.yoast.noindex, none.yoast.robotsAdvanced, none.featuredMediaId], ["", null, [], null]);
});

test("readPostsPhp reads every post in one WordPress start-up and takes nothing but numbers", () => {
  const php = readPostsPhp([12, 34]);
  assert.match(php, /foreach \(\[12,34\] as \$id\)/);
  assert.match(php, /get_post\(\$id\)/);
  assert.match(php, /get_permalink\(\$p\)/);
  assert.match(php, /'_yoast_wpseo_title'/);
  assert.match(php, /'_thumbnail_id'/);
  assert.match(php, /unset\(\$a\['filter'\]\)/, "same fields as wp post get prints");
  assert.match(readPostsPhp([7.9, -1, 0, Number.NaN, "5; system('x')"]), /foreach \(\[7\] as \$id\)/, "anything that is not a positive whole number is dropped");
  assert.equal((php.match(/get_post\(/g) ?? []).length, 1, "one loop, not one statement per post");
  assert.ok(MAX_POSTS_PER_READ >= 10);
});

test("shapePost keeps the single-post reply, omits or cuts content, and reports a missing post", () => {
  const row = {
    id: 12, url: "https://example.com/hello/",
    post: { ID: 12, post_title: "Hello", post_content: "x".repeat(5000), post_content_filtered: "", post_status: "publish" },
    meta: { _yoast_wpseo_title: "SEO title", _thumbnail_id: "3" },
  };
  const full = shapePost(row, true);
  assert.deepEqual(Object.keys(full), ["url", "ID", "post_title", "post_status", "post_content", "featuredMediaId", "yoast"], "post_content_filtered is never returned");
  assert.equal(full.post_content.length, 5000);
  assert.equal(full.yoast.seoTitle, "SEO title");
  assert.equal(full.featuredMediaId, 3);
  assert.equal(shapePost(row, false).post_content, "(omitted, 5000 chars)");
  const cut = shapePost(row, true, 2000);
  assert.ok(cut.post_content.startsWith("x".repeat(2000) + "\n…(cut here: 5000 chars in all"), "long content in a batch is cut and says how to get the rest");
  assert.deepEqual(shapePost({ id: 99, error: "not found" }, true), { ID: 99, error: "Post 99 not found." });
  assert.equal(shapePost({ ...row, meta: [] }, true).yoast.seoTitle, "", "an empty meta list from PHP is still read");
});

test("seoMetaUpdates writes only the fields that were passed, and an empty value means delete", () => {
  assert.deepEqual(seoMetaUpdates({}), [], "nothing passed, nothing written");
  assert.deepEqual(seoMetaUpdates({ seoTitle: "A \"quoted\" title \\ %%sep%% %%sitename%%", metaDescription: "" }), [
    ["_yoast_wpseo_title", "A \"quoted\" title \\ %%sep%% %%sitename%%"],
    ["_yoast_wpseo_metadesc", ""],
  ], "text goes through untouched; the empty string is kept so the helper deletes the meta");
  assert.deepEqual(seoMetaUpdates({ noindex: true }), [["_yoast_wpseo_meta-robots-noindex", "1"]]);
  assert.deepEqual(seoMetaUpdates({ noindex: false }), [["_yoast_wpseo_meta-robots-noindex", "2"]], "Yoast stores 2 for an explicit index");
  assert.deepEqual(seoMetaUpdates({ noindex: null }), [["_yoast_wpseo_meta-robots-noindex", ""]], "null goes back to the site default");
  assert.deepEqual(seoMetaUpdates({ cornerstone: true, primaryCategory: 7, robotsAdvanced: ["noarchive", "nosnippet"] }), [
    ["_yoast_wpseo_is_cornerstone", "1"],
    ["_yoast_wpseo_primary_category", "7"],
    ["_yoast_wpseo_meta-robots-adv", "noarchive,nosnippet"],
  ]);
  assert.deepEqual(seoMetaUpdates({ cornerstone: false, primaryCategory: null, robotsAdvanced: [] }).map(([, v]) => v), ["", "", ""], "each of the three clears its meta");
  const all = seoMetaUpdates({ seoTitle: "t", metaDescription: "d", focusKeyword: "k", canonical: "https://example.com/a/", noindex: false, ogTitle: "o", ogDescription: "o", ogImage: "https://example.com/i.jpg", twitterTitle: "t", twitterDescription: "t", twitterImage: "https://example.com/i.jpg", schemaPageType: "FAQPage", schemaArticleType: "Article", cornerstone: true, primaryCategory: 3, breadcrumbTitle: "b", robotsAdvanced: ["none"] });
  assert.equal(all.length, 17, "every documented field maps to one meta key");
  assert.equal(new Set(all.map(([k]) => k)).size, 17, "and no two fields share a key");
  assert.ok(all.every(([k]) => /^_yoast_wpseo_[a-z0-9_-]+$/.test(k)), "every key passes the helper's own check, which refuses anything else");
});
