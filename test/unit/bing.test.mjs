import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregateBingStats, bingDate, bingErrorMessage, bingMarket, bingMs, bingTime, bingUrlState, crawlSignals, decodeIssues, matchBingSite, relatedKeywordRows, stopNote, summarizeCrawl, summarizeKeywordVolume, summarizeUrlScan, throttleGate, throttleWake, volumeRank, volumeSpike, KEYWORD_THROTTLE_WAITS_MS } from "../../dist/tools/bing.js";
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

test("keyword volume: totals, per-week and per-month averages, peak week, months as weekly averages", () => {
  const rows = [
    // out of order on purpose; June has one week, July two, August one
    { Date: d("2026-07-11"), Impressions: 300, BroadImpressions: 3000 },
    { Date: d("2026-06-27"), Impressions: 100, BroadImpressions: 1000 },
    { Date: d("2026-07-04"), Impressions: 200, BroadImpressions: 2000 },
    { Date: d("2026-08-01"), Impressions: 600, BroadImpressions: 6000 },
  ];
  const v = summarizeKeywordVolume("walking tour", rows);
  assert.equal(v.keyword, "walking tour");
  assert.equal(v.weeks, 4);
  assert.equal(v.firstWeek, "2026-06-27");
  assert.equal(v.lastWeek, "2026-08-01");
  assert.equal(v.exact, 1200);
  assert.equal(v.broad, 12000);
  assert.equal(v.exactPerWeek, 300);
  assert.equal(v.broadPerWeek, 3000);
  assert.equal(v.exactPerMonth, 1300, "300 a week over 52 weeks, spread over 12 months");
  assert.equal(v.last4WeeksExactPerWeek, 300);
  assert.equal(v.medianExactPerWeek, 250, "even count: mean of the two middle weeks");
  assert.ok(!("spike" in v), "four weeks are too few to call one of them a spike");
  assert.deepEqual(v.peakWeek, { week: "2026-08-01", exact: 600 });
  assert.deepEqual(v.months, [
    { month: "2026-06", weeks: 1, exactPerWeek: 100, broadPerWeek: 1000 },
    { month: "2026-07", weeks: 2, exactPerWeek: 250, broadPerWeek: 2500 },
    { month: "2026-08", weeks: 1, exactPerWeek: 600, broadPerWeek: 6000 },
  ]);
  assert.ok(!("noData" in v));
});

test("keyword volume: the recent figure covers only the last four weeks", () => {
  const rows = [10, 10, 10, 10, 50, 50, 50, 50].map((n, i) => ({ Date: d(`2026-09-${String(1 + i * 3).padStart(2, "0")}`), Impressions: n, BroadImpressions: n }));
  const v = summarizeKeywordVolume("k", rows);
  assert.equal(v.exactPerWeek, 30);
  assert.equal(v.last4WeeksExactPerWeek, 50);
});

test("keyword volume: no rows, or only undated rows, is 'no data' and sorts as zero", () => {
  assert.deepEqual(summarizeKeywordVolume("rare phrase", []), { keyword: "rare phrase", weeks: 0, exact: 0, broad: 0, noData: true });
  assert.equal(summarizeKeywordVolume("x", [{ Impressions: 5 }]).noData, true);
  // a keyword Bing lists with zero exact searches still has data (broad matches)
  const zero = summarizeKeywordVolume("z", [{ Date: d("2026-10-03"), Impressions: 0, BroadImpressions: 142 }]);
  assert.equal(zero.exact, 0);
  assert.equal(zero.broad, 142);
  assert.ok(!("noData" in zero));
});

test("related keywords: largest first, without the keyword itself, repeats or blanks, capped", () => {
  const rows = [
    { Query: "seville weather", Impressions: 20, BroadImpressions: 30 },
    { Query: "Seville", Impressions: 999, BroadImpressions: 999 },
    { Query: "things to do in seville", Impressions: 80, BroadImpressions: 100 },
    { Query: "Seville Weather", Impressions: 5, BroadImpressions: 5 },
    { Query: " ", Impressions: 7 },
    { Query: "seville map", Impressions: 20, BroadImpressions: 50 },
    { Query: "seville oranges" },
  ];
  assert.deepEqual(relatedKeywordRows(" seville ", rows, 3), [
    { keyword: "things to do in seville", exact: 80, broad: 100 },
    { keyword: "seville map", exact: 20, broad: 50 },
    { keyword: "seville weather", exact: 20, broad: 30 },
  ]);
  assert.equal(relatedKeywordRows("seville", rows, 50).length, 4);
  assert.deepEqual(relatedKeywordRows("seville", rows, 50).at(-1), { keyword: "seville oranges", exact: 0, broad: 0 });
});

test("Bing market: country lower-case, language as ll-CC, blanks left out", () => {
  assert.deepEqual(bingMarket("GB", "en-gb"), { country: "gb", language: "en-GB" });
  assert.deepEqual(bingMarket(" es ", "ES_es"), { country: "es", language: "es-ES" });
  assert.deepEqual(bingMarket(), {});
  assert.deepEqual(bingMarket("", "  "), {});
  assert.deepEqual(bingMarket("us"), { country: "us" });
});

test("bing_keyword_volume is a read-only tool in the bing toolset", async () => {
  const { isWriteTool } = await import("../../dist/server.js");
  assert.equal(toolsetOf("bing_keyword_volume"), "bing");
  assert.equal(isWriteTool("bing_keyword_volume"), false);
  assert.equal(isWriteTool("bing_submit_sitemap"), true);
});

const weekly = (values, start = "2026-06-20") => values.map((n, i) => ({ Date: d(new Date(Date.parse(start) + i * 7 * 864e5).toISOString().slice(0, 10)), Impressions: n, BroadImpressions: n * 2 }));

test("keyword volume: one runaway week is flagged, and the median and the average without it tell the normal level", () => {
  // 24 ordinary weeks around 400 and one at 166,179: the plain average says 30,000 a month
  const values = Array.from({ length: 25 }, (_, i) => 380 + (i % 5) * 10);
  values[21] = 166179;
  const v = summarizeKeywordVolume("place name", weekly(values));
  assert.equal(v.medianExactPerWeek, 400);
  assert.ok(v.exactPerMonth > 29000, "the mean is dragged up by the one week");
  assert.equal(v.spike.week, v.peakWeek.week);
  assert.equal(v.spike.exact, 166179);
  assert.equal(v.spike.timesMedian, 415);
  assert.ok(v.spike.exactPerMonthWithout > 1650 && v.spike.exactPerMonthWithout < 1800, "about 400 a week once the week is left out");
});

test("keyword volume: a season is not a spike, and small or short series are never flagged", () => {
  // a holiday ramp: the weeks next to the peak are high too
  const ramp = [300, 320, 400, 420, 500, 600, 700, 900, 1100, 1500, 2000, 3500, 6000, 9000, 17000, 21000, 19000];
  assert.equal(volumeSpike(weekly(ramp).map((r, i) => ({ week: String(i).padStart(2, "0"), exact: r.Impressions }))), null);
  assert.ok(!("spike" in summarizeKeywordVolume("holiday", weekly(ramp))));
  const w = (values) => values.map((n, i) => ({ week: `w${String(i).padStart(2, "0")}`, exact: n }));
  assert.equal(volumeSpike(w([2, 3, 1, 2, 20, 2, 3, 1])), null, "a peak of 20 searches is noise, not a spike");
  assert.equal(volumeSpike(w([100, 100, 5000, 100, 100])), null, "fewer than six weeks");
  assert.equal(volumeSpike(w([100, 110, 90, 100, 290, 100, 105])), null, "under three times the next week");
  assert.equal(volumeSpike(w([100, 2000, 90, 100, 2100, 100, 105])), null, "two high weeks: neither stands alone");
  assert.equal(volumeSpike(w([400, 420, 380, 400, 1600, 410, 390])), null, "four times the median is not enough");
  assert.deepEqual(volumeSpike(w([0, 0, 0, 60, 0, 0, 0])), { week: "w03", exact: 60, timesMedian: 60, exactPerMonthWithout: 0 }, "a median of zero counts as one");
  assert.deepEqual(volumeSpike(w([100, 110, 90, 100, 900, 100, 105])), { week: "w04", exact: 900, timesMedian: 9, exactPerMonthWithout: 437 });
});

test("keyword ranking counts a spike week as an ordinary one", () => {
  const steady = summarizeKeywordVolume("steady", weekly(Array.from({ length: 25 }, () => 1000)));
  const values = Array.from({ length: 25 }, () => 400); values[10] = 166179;
  const spiky = summarizeKeywordVolume("spiky", weekly(values));
  assert.ok(spiky.exact > steady.exact, "by raw total the spiky keyword looks seven times bigger");
  assert.equal(volumeRank(spiky), 25 * 400);
  assert.equal(volumeRank(steady), 25000);
  assert.ok(volumeRank(steady) > volumeRank(spiky));
  assert.equal(volumeRank({ keyword: "none", weeks: 0, exact: 0, broad: 0, noData: true }), 0);
  assert.equal(volumeRank({ keyword: "failed", weeks: 0, exact: 0, broad: 0, error: "x" }), 0);
});

// A clock that only moves when something sleeps, so the gate's waits can be read off exactly.
function fakeClock() {
  let t = 0; const slept = [];
  return { now: () => t, slept, sleep: async (ms) => { const target = t + ms; slept.push(ms); await Promise.resolve(); t = Math.max(t, target); } };
}
class Refused extends Error {}
const refusedTimes = (n, value = "ok") => { let calls = 0; const fn = async () => { calls++; if (calls <= n) throw new Refused("throttled"); return value; }; fn.calls = () => calls; return fn; };
const isRefused = (e) => e instanceof Refused;

test("throttle gate: no refusal means no waiting; other errors pass straight through", async () => {
  const clock = fakeClock(), gate = throttleGate([5000, 10000], isRefused, clock.sleep, clock.now);
  assert.equal(await gate.run(async () => 42), 42);
  await assert.rejects(gate.run(async () => { throw new Error("bad market"); }), /bad market/);
  assert.deepEqual(clock.slept, []);
  assert.deepEqual(gate.stats(), { pauses: 0, waitedSeconds: 0 });
});

test("throttle gate: a refused call waits the scheduled pauses, then succeeds", async () => {
  const clock = fakeClock(), gate = throttleGate([5000, 10000, 15000], isRefused, clock.sleep, clock.now);
  const fn = refusedTimes(2);
  assert.equal(await gate.run(fn), "ok");
  assert.equal(fn.calls(), 3);
  assert.deepEqual(clock.slept, [5000, 10000]);
  assert.deepEqual(gate.stats(), { pauses: 2, waitedSeconds: 15 });
});

test("throttle gate: calls refused at the same moment share one pause", async () => {
  const clock = fakeClock(), gate = throttleGate([5000, 10000, 15000], isRefused, clock.sleep, clock.now);
  const fns = [refusedTimes(1, "a"), refusedTimes(1, "b"), refusedTimes(1, "c"), refusedTimes(1, "d")];
  assert.deepEqual(await Promise.all(fns.map((fn) => gate.run(fn))), ["a", "b", "c", "d"]);
  assert.equal(gate.stats().pauses, 1, "four refusals, one pause");
  assert.equal(clock.now(), 5000, "everyone waited the same five seconds, not twenty");
  assert.ok(fns.every((fn) => fn.calls() === 2));
});

test("throttle gate: when the pauses are used up the refusal is final, and later calls do not wait again", async () => {
  const clock = fakeClock(), gate = throttleGate([5000, 10000], isRefused, clock.sleep, clock.now);
  await assert.rejects(gate.run(refusedTimes(99)), Refused);
  assert.equal(clock.now(), 15000);
  assert.deepEqual(gate.stats(), { pauses: 2, waitedSeconds: 15 });
  const before = clock.slept.length;
  await assert.rejects(gate.run(refusedTimes(99)), Refused);
  assert.equal(clock.slept.length, before, "a later call in the same batch fails at once");
  assert.equal(await gate.run(async () => "fine"), "fine", "and a call Bing does answer still goes through");
});

test("keyword throttle schedule stays under a minute in total", () => {
  const total = KEYWORD_THROTTLE_WAITS_MS.reduce((n, ms) => n + ms, 0);
  assert.ok(total >= 30_000 && total <= 60_000, `waits add up to ${total} ms`);
});
