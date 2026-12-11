import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_ROWS, truncationOf, summarizeInspection } from "../../dist/tools/gsc.js";

test("truncationOf flags a response that came back at the row limit", () => {
  const full = truncationOf(MAX_ROWS);
  assert.equal(full.truncated, true);
  assert.match(full.truncationNote, /25000 rows/);
  const partial = truncationOf(MAX_ROWS - 1);
  assert.deepEqual(partial, { truncated: false });
  assert.equal(truncationOf(10, 10).truncated, true);
  assert.equal(truncationOf(9, 10).truncated, false);
});

const INSPECTION = {
  indexStatusResult: {
    verdict: "PASS",
    coverageState: "Submitted and indexed",
    googleCanonical: "https://example.com/a",
    userCanonical: "https://example.com/a",
    sitemap: ["https://example.com/post-sitemap.xml"],
    referringUrls: ["https://example.com/1", "https://example.com/2", "https://example.com/3", "https://example.com/4", "https://example.com/5", "https://example.com/6"],
  },
  mobileUsabilityResult: { verdict: "VERDICT_UNSPECIFIED" },
  richResultsResult: {
    detectedItems: [
      {
        richResultType: "Breadcrumbs",
        items: [
          { name: "Breadcrumb 1", issues: [{ issueMessage: "Missing field 'item'", severity: "ERROR" }] },
          { name: "Breadcrumb 2", issues: [{ issueMessage: "Missing field 'item'", severity: "ERROR" }, { issueMessage: "Missing field 'name'", severity: "WARNING" }] },
        ],
      },
      { richResultType: "Article", items: [{ name: "Article" }] },
    ],
  },
};

test("summarizeInspection keeps sitemaps, caps referring URLs and reports the real count", () => {
  const r = summarizeInspection("https://example.com/a", INSPECTION);
  assert.deepEqual(r.sitemaps, ["https://example.com/post-sitemap.xml"]);
  assert.equal(r.referringUrls.length, 5);
  assert.equal(r.referringUrlsTotal, 6);
  assert.equal(r.canonicalMismatch, false);
  assert.equal(r.problem, false);
  assert.equal(r.orphan, undefined);
  assert.equal(r.mobileUsability, "VERDICT_UNSPECIFIED");
});

test("summarizeInspection surfaces rich result issues with severity, deduped per type", () => {
  const r = summarizeInspection("https://example.com/a", INSPECTION);
  assert.deepEqual(r.richResults, [
    {
      type: "Breadcrumbs",
      items: 2,
      issues: [
        { severity: "ERROR", message: "Missing field 'item'", items: 2 },
        { severity: "WARNING", message: "Missing field 'name'", items: 1 },
      ],
    },
    { type: "Article", items: 1, issues: undefined },
  ]);
});

test("summarizeInspection marks an indexed URL with no sitemap and no referring URLs as an orphan", () => {
  // lastCrawlTime marks a complete inspection result; without it the lists being empty proves nothing.
  const r = summarizeInspection("https://example.com/orphan", { indexStatusResult: { verdict: "PASS", coverageState: "Indexed, not submitted in sitemap", lastCrawlTime: "2026-09-16T01:58:56Z" } });
  assert.equal(r.orphan, true);
  assert.equal(r.sitemaps, undefined);
  assert.equal(r.referringUrls, undefined);
  assert.equal(r.referringUrlsTotal, undefined);
  assert.equal(r.richResults, undefined);
  // Only signals that exist end up in the JSON, so batches of 100 URLs stay small.
  assert.ok(!JSON.stringify(r).includes("null"));
});

test("summarizeInspection flags canonical mismatches and non-indexed URLs as problems", () => {
  const mismatch = summarizeInspection("https://example.com/b", {
    indexStatusResult: { verdict: "PASS", googleCanonical: "https://example.com/c", userCanonical: "https://example.com/b", sitemap: ["https://example.com/sitemap.xml"] },
  });
  assert.equal(mismatch.canonicalMismatch, true);
  assert.equal(mismatch.problem, true);
  assert.equal(mismatch.orphan, undefined, "a URL listed in a sitemap is never an orphan");
  const missing = summarizeInspection("https://example.com/d", undefined);
  assert.equal(missing.problem, true);
  assert.equal(missing.verdict, undefined);
});

test("summarizeInspection does not call a URL orphaned on a partial inspection result", () => {
  // Google omits sitemap/referringUrls (and lastCrawlTime) on partial results; absent must not read as "none".
  const partial = summarizeInspection("https://example.com/a", { indexStatusResult: { verdict: "PASS", coverageState: "Submitted and indexed" } });
  assert.equal(partial.orphan, undefined);
  const full = summarizeInspection("https://example.com/b", { indexStatusResult: { verdict: "PASS", lastCrawlTime: "2026-09-16T01:58:56Z" } });
  assert.equal(full.orphan, true);
});

test("summarizeAiFeatures reports AI Overviews/AI Mode share and only compares when the previous period has AI data", async () => {
  const { summarizeAiFeatures, AI_SCOPE_FROM } = await import("../../dist/tools/gsc.js");
  const row = (clicks, impressions) => ({ keys: {}, clicks, impressions, ctr: impressions ? clicks / impressions : null, position: null });
  const s = summarizeAiFeatures([row(101, 7195)], [row(80, 6000)], { clicks: 509, impressions: 35347 }, { clicks: 400, impressions: 30000 }, "2026-10-12");
  assert.equal(s.clicks, 101);
  assert.equal(s.shareOfClicks, 0.198);
  assert.equal(s.shareOfImpressions, 0.204);
  assert.deepEqual(s.previous, { clicks: 80, impressions: 6000, shareOfClicks: 0.2 });
  assert.ok(!/No comparison/.test(s.note));
  const early = summarizeAiFeatures([row(5, 50)], [], { clicks: 10, impressions: 100 }, { clicks: 8, impressions: 90 }, "2026-05-01");
  assert.equal(early.previous, undefined, "a previous period starting before the AI data must not read as zero");
  assert.match(early.note, new RegExp(AI_SCOPE_FROM));
  const none = summarizeAiFeatures([], [], { clicks: 0, impressions: 0 }, { clicks: 0, impressions: 0 }, "2026-11-01");
  assert.equal(none.clicks, 0);
  assert.equal(none.shareOfClicks, null);
  assert.deepEqual(summarizeAiFeatures(new Error("boom"), [], { clicks: 1, impressions: 1 }, { clicks: 1, impressions: 1 }, "2026-11-01"), { error: "boom" });
});

test("summarizeBranded splits branded and non-branded rows and explains an unclassified property", async () => {
  const { summarizeBranded } = await import("../../dist/tools/gsc.js");
  const rows = [
    { keys: { brandedClassification: "NON_BRANDED" }, clicks: 504, impressions: 35307, ctr: 0.0143, position: 9.1 },
    { keys: { brandedClassification: "BRANDED" }, clicks: 5, impressions: 40, ctr: 0.125, position: 1.2 },
  ];
  const b = summarizeBranded(rows, 509);
  assert.equal(b.branded.clicks, 5);
  assert.equal(b.nonBranded.clicks, 504);
  assert.equal(b.brandedShareOfClicks, 0.01);
  const empty = summarizeBranded([], 10);
  assert.match(empty.note, /enough query volume/);
  assert.equal(summarizeBranded([rows[0]], 504).branded.clicks, 0);
  assert.deepEqual(summarizeBranded(new Error("x"), 1), { error: "x" });
});

test("parseRankingIncidents reads the Search Status feed: ranking only, preannounced updates are not rolling out", async () => {
  const { parseRankingIncidents } = await import("../../dist/tools/gsc.js");
  // Shapes copied from status.search.google.com/incidents.json (December 2026).
  const feed = [
    { service_name: "Ranking", external_desc: "December 2026 core update", begin: "2026-11-24T15:02:00+00:00", end: null, uri: "incidents/AXrq",
      updates: [{ when: "2026-11-24T15:03:11+00:00", text: "Preannounced the December 2026 core update, which focuses on..." }] },
    { service_name: "Ranking", external_desc: "November 2026 core update", begin: "2026-11-10T18:06:00+00:00", end: "2026-11-24T14:03:00+00:00", uri: "incidents/WLxc",
      updates: [{ when: "2026-11-24T14:03:26+00:00", text: "The rollout was complete as of November 24, 2026." }, { when: "2026-11-10T18:07:10+00:00", text: "Released the November 2026 core update" }] },
    { service_name: "Serving", external_desc: "Serving issue", begin: "2026-02-25T03:55:00+00:00", end: "2026-02-25T04:10:00+00:00" },
    { service_name: "Ranking", external_desc: "Later core update", begin: "2026-12-01T10:00:00+00:00", end: null,
      updates: [{ when: "2026-12-01T10:00:00+00:00", text: "Preannounced the update" }, { when: "2026-12-15T09:00:00+00:00", text: "Released the update. The rollout may take up to 2 weeks." }] },
  ];
  const u = parseRankingIncidents(feed);
  assert.deepEqual(u.map((x) => [x.name, x.start, x.end, x.status]), [
    ["Later core update", "2026-12-15", null, "rolling out"],
    ["December 2026 core update", "2026-11-24", null, "announced"],
    ["November 2026 core update", "2026-11-10", "2026-11-24", "complete"],
  ]);
  assert.equal(u[2].url, "https://status.search.google.com/incidents/WLxc");
  assert.deepEqual(parseRankingIncidents({ not: "an array" }), []);
});

test("matchUpdates finds updates overlapping either period and stays silent when nothing applies", async () => {
  const { matchUpdates } = await import("../../dist/tools/gsc.js");
  const all = [
    { name: "Dec core", start: "2026-11-24", end: null, status: "announced" },
    { name: "Nov core", start: "2026-11-10", end: "2026-11-24", status: "complete" },
    { name: "Sep spam", start: "2026-09-24", end: "2026-10-08", status: "complete" },
    { name: "Dec 2025 core", start: "2025-12-11", end: "2025-12-29", status: "complete" },
  ];
  const m = matchUpdates(all, { current: { start: "2026-11-13", end: "2026-12-10" }, previous: { start: "2026-10-16", end: "2026-11-12" } }, "2026-12-11");
  assert.deepEqual(m.updates.map((x) => [x.name, x.overlaps]), [["Nov core", ["current", "previous"]]]);
  assert.deepEqual(m.announced, ["Dec core"]);
  assert.equal(m.note, undefined);
  const old = matchUpdates(all.slice(1), { current: { start: "2025-06-01", end: "2025-06-30" } }, "2026-12-11");
  assert.match(old.note, /since 2025-12-11/);
  assert.equal(matchUpdates(all.slice(1), { current: { start: "2026-07-01", end: "2026-07-31" } }, "2026-12-11"), undefined);
  const rolling = matchUpdates([{ name: "Live", start: "2026-12-05", end: null, status: "rolling out" }], { current: { start: "2026-12-08", end: "2026-12-10" } }, "2026-12-11");
  assert.equal(rolling.updates[0].name, "Live", "an update without an end runs until today");
});
