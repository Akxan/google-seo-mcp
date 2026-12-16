import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateBingStats, bingDate, bingErrorMessage, bingMs, bingTime, bingUrlState, crawlSignals, decodeIssues, matchBingSite, stopNote, summarizeCrawl, summarizeUrlScan, throttleWake } from "../../dist/tools/bing.js";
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

test("summarizeCrawl adds up the daily counts and keeps the running page counts at both ends", () => {
  const rows = [
    { Date: d("2026-12-01"), CrawledPages: 10, CrawlErrors: 0, Code2xx: 250, Code301: 2, Code4xx: 0, Code5xx: 1, AllOtherCodes: 0, InIndex: 100, InLinks: 5 },
    { Date: d("2026-12-02"), CrawledPages: 20, CrawlErrors: 2, Code2xx: 252, Code301: 2, Code4xx: 2, Code5xx: 0, AllOtherCodes: 0, InIndex: 110, InLinks: 6 },
    { Date: d("2026-11-01"), CrawledPages: 999, Code2xx: 999, InIndex: 1, InLinks: 1 },
  ];
  const s = summarizeCrawl(rows, "2026-11-30", "2026-12-31");
  assert.deepEqual(s.days, { count: 2, first: "2026-12-01", last: "2026-12-02" });
  assert.deepEqual(s.totals, { crawledPages: 30, crawlErrors: 2, code4xx: 2 }, "only what Bing did per day is added up");
  assert.deepEqual(s.pageStates, { code2xx: { latest: 252, atStart: 250 }, code301: { latest: 2, atStart: 2 }, code5xx: { latest: 0, atStart: 1 } },
    "2xx, 301 and 5xx are how many known pages are in that state: 502 pages never answered 2xx here");
  assert.deepEqual(s.inIndex, { latest: 110, atStart: 100 });
  assert.deepEqual(s.inboundLinks, { latest: 6, atStart: 5 });
  assert.deepEqual(s.daily[1], { date: "2026-12-02", crawled: 20, errors: 2, inIndex: 110 });
  const empty = summarizeCrawl([], "2026-11-30", "2026-12-31");
  assert.deepEqual([empty.inIndex, empty.totals, empty.pageStates], [null, { crawledPages: 0 }, {}]);
});

test("crawlSignals says when Bing stopped fetching, the index shrank or a sitemap is missing or stale", () => {
  const day = (i, crawled, errors, inIndex = 240) => ({ date: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10), crawled, errors, inIndex });
  const sum = (daily, atStart, latest) => ({ daily, inIndex: { atStart, latest }, days: { count: daily.length, first: daily[0]?.date ?? null, last: daily.at(-1)?.date ?? null } });

  const dead = sum([day(0, 5, 1), day(1, 3, 0), ...Array.from({ length: 40 }, (_, i) => day(2 + i, 0, i % 4 ? 2 : 0))], 243, 237);
  const [stopped] = crawlSignals(dead);
  assert.match(stopped, /no page on the last 40 days it reported \(since 2026-11-03\) and logged crawl errors on 30 of them: Bingbot probably cannot reach the site/);
  assert.equal(crawlSignals(dead).length, 1, "a 2% drop in the index is not worth a line");

  const quiet = sum(Array.from({ length: 20 }, (_, i) => day(i, 0, 0)), 23, 23);
  assert.deepEqual(crawlSignals(quiet), ["Bing fetched no page on the last 20 days it reported (since 2026-11-01 or earlier)."], "no errors: said without guessing at a cause");
  assert.deepEqual(crawlSignals(sum([...Array.from({ length: 13 }, (_, i) => day(i, 0, 1))], 50, 50)), [], "under two weeks is normal for a small site");
  assert.deepEqual(crawlSignals(sum([...Array.from({ length: 30 }, (_, i) => day(i, 0, 1)), day(30, 4, 0)], 50, 50)), [], "a fetch on the last day ends the run");

  const shrinking = sum([day(0, 9, 0), day(1, 12, 0)], 346, 286);
  assert.deepEqual(crawlSignals(shrinking), ["Pages in Bing's index fell from 346 to 286 (-17%) between 2026-11-01 and 2026-11-02."]);
  assert.deepEqual(crawlSignals(sum([day(0, 9, 0)], 15, 5)), [], "too few pages to call a trend");
  assert.deepEqual(crawlSignals(sum([day(0, 9, 0)], 635, 679)), [], "growth is not a warning");

  const healthy = sum([day(0, 9, 0)], 100, 100);
  assert.deepEqual(crawlSignals(healthy, [], "2026-12-16"), ["No sitemap is registered with Bing (bing_submit_sitemap adds one)."]);
  assert.deepEqual(crawlSignals(healthy, [
    { url: "https://example.com/sitemap.xml", lastRead: "2026-12-14T08:00:00Z" },
    { url: "https://example.com/old.xml", lastRead: "2026-09-02T10:00:00Z" },
    { url: "https://example.com/new.xml", lastRead: null },
  ], "2026-12-16"), [
    "Bing last read the sitemap https://example.com/old.xml on 2026-09-02 (bing_submit_sitemap resubmits it).",
    "Bing has never read the sitemap https://example.com/new.xml.",
  ]);
  assert.deepEqual(crawlSignals(healthy, [{ url: "https://example.com/sitemap.xml", lastRead: "2026-11-16T00:00:00Z" }], "2026-12-16"), [], "exactly 30 days is not yet stale");
  assert.deepEqual(crawlSignals(healthy), [], "without the sitemap list nothing is said about sitemaps");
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

test("bingUrlState tells no-record, not-yet-crawled, empty copy and normal apart", () => {
  const never = "/Date(-62135596800000)/";
  const found = d("2026-03-03T00:00:00Z"), crawled = d("2026-11-01T00:00:00Z");
  assert.equal(bingUrlState({ DiscoveryDate: never, LastCrawledDate: never, DocumentSize: 0 }), "unknown");
  assert.equal(bingUrlState({ DiscoveryDate: found, LastCrawledDate: never, DocumentSize: 0 }), "notCrawled");
  assert.equal(bingUrlState({ DiscoveryDate: found, LastCrawledDate: crawled, DocumentSize: 0 }), "empty");
  assert.equal(bingUrlState({ DiscoveryDate: found, LastCrawledDate: crawled }), "empty", "a missing size is no content either");
  assert.equal(bingUrlState({ DiscoveryDate: found, LastCrawledDate: crawled, DocumentSize: 339699 }), "ok");
  // Bing returns some crawled URLs without a discovery date: the crawl decides.
  assert.equal(bingUrlState({ DiscoveryDate: never, LastCrawledDate: crawled, DocumentSize: 4200 }), "ok");
  assert.equal(bingUrlState({ DiscoveryDate: never, LastCrawledDate: crawled, DocumentSize: 0 }), "empty");
  assert.equal(bingUrlState(null), "unknown");
});

test("summarizeUrlScan counts every state and lists only the URLs that need attention", () => {
  const row = (url, state, extra = {}) => ({ url, state, known: state !== "unknown", discovered: state === "unknown" ? null : "2026-03-03T00:00:00Z", lastCrawled: null, anchors: 0, ...extra });
  const r = summarizeUrlScan([
    row("https://example.com/", "ok", { lastCrawled: "2026-12-12T00:00:00Z", documentSize: 5000 }),
    row("https://example.com/a/", "empty", { lastCrawled: "2026-11-01T00:00:00Z", httpStatus: 200 }),
    row("https://example.com/b/", "unknown"),
    row("https://example.com/c/", "notCrawled"),
    { url: "https://example.com/d/", error: "Bing Webmaster API GetUrlInfo failed (HTTP 400, ErrorCode 2): UnknownError" },
  ]);
  assert.deepEqual(r.counts, { ok: 1, empty: 1, notCrawled: 1, unknown: 1, error: 1 });
  assert.deepEqual(r.problems.map((p) => [p.url, p.state]), [
    ["https://example.com/a/", "empty"], ["https://example.com/b/", "unknown"], ["https://example.com/c/", "notCrawled"], ["https://example.com/d/", "error"],
  ]);
  assert.deepEqual(r.problems[0], { url: "https://example.com/a/", state: "empty", discovered: "2026-03-03T00:00:00Z", lastCrawled: "2026-11-01T00:00:00Z", httpStatus: 200 });
  assert.deepEqual(r.problems[1], { url: "https://example.com/b/", state: "unknown" }, "nulls are left out");
});

// Bing rations URL lookups; a refused one waits for the minute to turn and is never retried every few seconds.
test("throttleWake waits out the minute that began with the first answered lookup", () => {
  const start = 1_000_000;
  assert.equal(throttleWake(start + 5_000, start), start + 61_000, "ten quick answers, then the rest of the minute");
  assert.equal(throttleWake(start + 59_000, start), start + 64_000, "never an immediate retry");
  assert.equal(throttleWake(start + 5_000, 0), start + 66_000, "window start unknown (refused on the first call): a full minute");
});

test("stopNote says why a lookup stopped short and what to do next", () => {
  assert.equal(stopNote(20, 0, false, "x"), "", "everything checked: nothing to explain");
  assert.match(stopNote(20, 91, false, "call again with offset=20"), /^91 URLs not checked yet\..*call again with offset=20 \(a larger maxSeconds/);
  assert.match(stopNote(27, 84, true, "call again with offset=27"), /^Bing stopped answering after 27 URLs\..*come back later.*then call again with offset=27\.$/);
  assert.match(stopNote(0, 172, true, "call again with offset=0"), /^Bing refused every lookup in this call\./, "an empty result is explained, not left looking like success");
});
