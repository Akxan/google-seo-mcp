import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateBingStats, bingDate, bingErrorMessage, bingMs, bingTime, decodeIssues, matchBingSite, summarizeCrawl } from "../../dist/tools/bing.js";
import { toolsetOf, TOOLSETS } from "../../dist/server.js";

const d = (iso) => `/Date(${Date.parse(iso)})/`;

test("Bing dates: epoch with or without offset, and year 1 means never", () => {
  assert.equal(bingMs("/Date(1789084800000)/"), 1789084800000);
  assert.equal(bingMs("/Date(1789084800000-0700)/"), 1789084800000, "the offset is display-only; the number is UTC");
  assert.equal(bingDate("/Date(1789084800000)/"), "2026-09-11");
  assert.equal(bingTime("/Date(1797102598000)/"), "2026-12-12T19:09:58Z");
  assert.equal(bingDate("/Date(-62135596800000)/"), null, "DateTime.MinValue: Bing has never seen it");
  assert.equal(bingDate(undefined), null);
  assert.equal(bingDate("2026-09-11"), null);
});

test("matchBingSite accepts the forms people and Search Console use", () => {
  const sites = [{ Url: "https://example.com/" }, { Url: "http://www.example.org/" }, { Url: "https://example.com/blog/" }];
  assert.equal(matchBingSite(sites, "example.com"), "https://example.com/");
  assert.equal(matchBingSite(sites, "sc-domain:example.com"), "https://example.com/");
  assert.equal(matchBingSite(sites, "https://www.example.com"), "https://example.com/", "www is the same site");
  assert.equal(matchBingSite(sites, "example.org"), "http://www.example.org/");
  assert.equal(matchBingSite(sites, "https://example.com/blog/post/"), "https://example.com/blog/", "the deepest registered folder wins");
  assert.equal(matchBingSite(sites, "example.net"), undefined);
  assert.equal(matchBingSite(sites, "notexample.com"), undefined, "no suffix matching");
});

test("aggregateBingStats sums weeks in range per item, weights position by impressions, caps CTR", () => {
  const rows = [
    { Query: "a", Clicks: 1, Impressions: 10, AvgImpressionPosition: 2, Date: d("2026-11-06") },
    { Query: "a", Clicks: 1, Impressions: 30, AvgImpressionPosition: 6, Date: d("2026-11-13") },
    { Query: "b", Clicks: 3, Impressions: 1, AvgImpressionPosition: 4, Date: d("2026-11-13") },
    { Query: "c", Clicks: 0, Impressions: 50, AvgImpressionPosition: -1, Date: d("2026-11-13") },
    { Query: "a", Clicks: 9, Impressions: 99, AvgImpressionPosition: 1, Date: d("2026-08-01") },
  ];
  const r = aggregateBingStats(rows, "2026-11-01", "2026-11-30", "query");
  assert.deepEqual(r.weeks, { count: 2, first: "2026-11-06", last: "2026-11-13" });
  assert.deepEqual(r.totals, { queries: 3, clicks: 5, impressions: 91, ctr: 0.0549 });
  assert.deepEqual(r.rows.map((x) => x.query), ["b", "a", "c"], "by clicks, then impressions");
  assert.deepEqual(r.rows[1], { query: "a", clicks: 2, impressions: 40, ctr: 0.05, position: 5 }, "(2×10 + 6×30) / 40");
  assert.equal(r.rows[0].ctr, 1, "Bing's 3 clicks on 1 impression is not a 300% CTR");
  assert.equal(r.rows[2].position, null, "-1 is Bing for no position");
  assert.deepEqual(aggregateBingStats(rows, "2026-11-01", "2026-11-30", "page", "impressions").rows.map((x) => x.page), ["c", "a", "b"]);
  assert.equal(aggregateBingStats(rows, "2026-11-01", "2026-11-30", "page").totals.pages, 3);
});

test("summarizeCrawl totals the window, keeps index and links at both ends, drops zero counters", () => {
  const rows = [
    { Date: d("2026-12-01"), CrawledPages: 10, CrawlErrors: 0, Code2xx: 8, Code4xx: 0, InIndex: 100, InLinks: 5 },
    { Date: d("2026-12-02"), CrawledPages: 20, CrawlErrors: 2, Code2xx: 15, Code4xx: 2, InIndex: 110, InLinks: 6 },
    { Date: d("2026-11-01"), CrawledPages: 999, InIndex: 1, InLinks: 1 },
  ];
  const s = summarizeCrawl(rows, "2026-11-30", "2026-12-31");
  assert.deepEqual(s.days, { count: 2, first: "2026-12-01", last: "2026-12-02" });
  assert.deepEqual(s.totals, { crawledPages: 30, crawlErrors: 2, code2xx: 23, code4xx: 2 });
  assert.deepEqual(s.inIndex, { latest: 110, atStart: 100 });
  assert.deepEqual(s.inboundLinks, { latest: 6, atStart: 5 });
  assert.deepEqual(s.daily[1], { date: "2026-12-02", crawled: 20, errors: 2, inIndex: 110 });
  const empty = summarizeCrawl([], "2026-11-30", "2026-12-31");
  assert.deepEqual([empty.inIndex, empty.totals], [null, { crawledPages: 0 }]);
});

test("decodeIssues reads Bing's bit flags and passes names through", () => {
  assert.deepEqual(decodeIssues(4 | 16), ["Code4xx", "BlockedByRobotsTxt"]);
  assert.deepEqual(decodeIssues(0), []);
  assert.deepEqual(decodeIssues("Code5xx, DnsErrors"), ["Code5xx", "DnsErrors"]);
  assert.deepEqual(decodeIssues(undefined), []);
});

test("bingErrorMessage turns Bing's error codes into next steps", () => {
  assert.match(bingErrorMessage("GetQueryStats", 400, { ErrorCode: 3, Message: "ERROR!!! InvalidApiKey" }), /BING_WEBMASTER_API_KEY.*API access/);
  assert.match(bingErrorMessage("GetQueryStats", 400, { ErrorCode: 14, Message: "ERROR!!! NotAuthorized" }), /bing_list_sites/);
  assert.match(bingErrorMessage("GetQueryStats", 400, { ErrorCode: 4 }), /throttling/);
  assert.equal(bingErrorMessage("GetFeeds", 500, undefined, "<html>oops</html>"), "Bing Webmaster API GetFeeds failed (HTTP 500): <html>oops</html>");
});

test("bing_ tools form their own toolset", () => {
  assert.equal(toolsetOf("bing_search_performance"), "bing");
  assert.ok(TOOLSETS.includes("bing"));
});
