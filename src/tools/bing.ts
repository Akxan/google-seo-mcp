/**
 * Bing Webmaster Tools over the JSON endpoint of the Webmaster API with an API key: read-only
 * reports plus sitemap submission. One key covers every site verified in the Bing account; sites can
 * be named the way Search Console names them (sc-domain:example.com) and are matched to Bing's own
 * URL form.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { envValue } from "../env.js";
import { heartbeat, resolveDate, round, tool } from "../util.js";
import { collectSitemapUrls, fetchWithTimeout } from "./web.js";

const API = "https://ssl.bing.com/webmaster/api.svc/json/";
const KEY_HELP = "Set BING_WEBMASTER_API_KEY: Bing Webmaster Tools → Settings (gear, top right) → API access → API Key → Generate. One key covers every site verified in that Bing account.";

/** Bing's weekly rows sometimes hold more clicks than impressions; a CTR above 100% is never real. */
const ctrOf = (clicks: number, impressions: number) => (impressions ? round(Math.min(1, clicks / impressions), 4) : 0);

/** Bing's error codes worth a specific hint; the rest are passed through with Bing's own message. */
export function bingErrorMessage(method: string, status: number, body: { ErrorCode?: number; Message?: string } | undefined, raw = ""): string {
  const code = body?.ErrorCode;
  if (code === 3) return `Bing rejected BING_WEBMASTER_API_KEY (InvalidApiKey). ${KEY_HELP}`;
  if (code === 14) return "This Bing account has no access to that site (NotAuthorized). Use a site listed by bing_list_sites; a new site has to be added and verified in Bing Webmaster Tools first (it can import sites from Search Console).";
  if (code === 4 || code === 5) return `Bing is throttling requests (ErrorCode ${code}); wait a minute and try again.`;
  const detail = body?.Message ?? (raw.trim().slice(0, 200) || "no details");
  return `Bing Webmaster API ${method} failed (HTTP ${status}${code !== undefined ? `, ErrorCode ${code}` : ""}): ${detail}`;
}

/** Bing refused the call for now (ErrorCode 4 or 5); the same call works once its window reopens. */
class BingThrottled extends Error {}

async function bingCall<T>(method: string, params: Record<string, string | number> = {}, post?: Record<string, unknown>, opts: { retryThrottle?: boolean } = {}): Promise<T> {
  const key = envValue("BING_WEBMASTER_API_KEY");
  if (!key) throw new Error(`Bing Webmaster API key missing. ${KEY_HELP}`);
  const url = new URL(method, API);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  url.searchParams.set("apikey", key);
  // The key travels in the query string, so keep it out of every message that could reach the client.
  const hide = (s: string) => s.split(key).join("***");
  // Bing throttles per user and per host (ErrorCode 4/5) after a few dozen quick calls; back off and retry.
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchWithTimeout(url.toString(), post
        ? { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(post) }
        : { headers: { Accept: "application/json" } }, 30_000);
    } catch (e) {
      throw new Error(hide(`Bing Webmaster API ${method} could not be reached: ${(e as Error).message}`));
    }
    const text = await res.text();
    let body: { d?: T; ErrorCode?: number; Message?: string } | undefined;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (res.ok && !body?.ErrorCode) return (body && "d" in body ? body.d : body) as T;
    const throttled = body?.ErrorCode === 4 || body?.ErrorCode === 5;
    if (throttled && opts.retryThrottle !== false && attempt < 3) { await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt)); continue; }
    const message = hide(bingErrorMessage(method, res.status, body, text));
    throw throttled ? new BingThrottled(message) : new Error(message);
  }
}

/** "/Date(1789084800000)/" or "/Date(1789084800000-0700)/" → epoch ms; Bing's "never" (year 1) → null. */
export function bingMs(s: unknown): number | null {
  const m = typeof s === "string" ? /\/Date\((-?\d+)/.exec(s) : null;
  if (!m) return null;
  const ms = Number(m[1]);
  return ms > 0 ? ms : null;
}
export const bingDate = (s: unknown) => { const ms = bingMs(s); return ms === null ? null : new Date(ms).toISOString().slice(0, 10); };
export const bingTime = (s: unknown) => { const ms = bingMs(s); return ms === null ? null : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); };

interface BingSite { Url: string; IsVerified?: boolean }

function siteKey(input: string): { host: string; path: string } | null {
  let s = input.trim().replace(/^sc-domain:/i, "");
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return { host: u.hostname.toLowerCase().replace(/^www\./, ""), path: u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/` };
  } catch {
    return null;
  }
}

/**
 * Pick the Bing site for what the caller typed: an exact URL, a bare domain, a www variant or a
 * Search Console 'sc-domain:' property all land on the site Bing lists for that host (the one with
 * the longest matching path, for sites registered on a folder). Pure, for tests.
 */
export function matchBingSite(sites: { Url: string }[], input: string): string | undefined {
  const want = siteKey(input);
  if (!want) return undefined;
  let best: { url: string; len: number } | undefined;
  for (const s of sites) {
    const k = siteKey(s.Url);
    if (!k || k.host !== want.host || !want.path.startsWith(k.path)) continue;
    if (!best || k.path.length > best.len) best = { url: s.Url, len: k.path.length };
  }
  return best?.url;
}

let siteCache: { at: number; sites: BingSite[] } | undefined;
async function userSites(): Promise<BingSite[]> {
  if (siteCache && Date.now() - siteCache.at < 10 * 60_000) return siteCache.sites;
  const sites = (await bingCall<BingSite[]>("GetUserSites")) ?? [];
  siteCache = { at: Date.now(), sites };
  return sites;
}

async function resolveSite(input: string): Promise<string> {
  const sites = await userSites();
  const hit = matchBingSite(sites, input);
  if (hit) return hit;
  throw new Error(`"${input}" is not a site in this Bing account. Sites: ${sites.map((s) => s.Url).join(", ") || "none"}. Add and verify it in Bing Webmaster Tools first (it can import sites from Search Console).`);
}

export interface BingStatRow { Query: string; Clicks: number; Impressions: number; AvgImpressionPosition?: number; Date: string }

/**
 * Bing sends query and page statistics as one row per item per week. Sum the weeks that fall in
 * [start, end] per item; position is the impression-weighted average (Bing writes -1 for "none").
 * Pure, for tests.
 */
export function aggregateBingStats(rows: BingStatRow[], start: string, end: string, label: "query" | "page", orderBy: "clicks" | "impressions" = "clicks") {
  const items = new Map<string, { clicks: number; impressions: number; posSum: number; posImpr: number }>();
  const weeks = new Set<string>();
  for (const r of rows) {
    const d = bingDate(r.Date);
    if (!d || d < start || d > end) continue;
    weeks.add(d);
    const e = items.get(r.Query) ?? { clicks: 0, impressions: 0, posSum: 0, posImpr: 0 };
    e.clicks += r.Clicks ?? 0;
    e.impressions += r.Impressions ?? 0;
    if ((r.AvgImpressionPosition ?? -1) > 0 && r.Impressions > 0) { e.posSum += r.AvgImpressionPosition! * r.Impressions; e.posImpr += r.Impressions; }
    items.set(r.Query, e);
  }
  const other = orderBy === "clicks" ? "impressions" : "clicks";
  const out = [...items].map(([key, e]) => ({
    [label]: key,
    clicks: e.clicks,
    impressions: e.impressions,
    ctr: ctrOf(e.clicks, e.impressions),
    position: e.posImpr ? round(e.posSum / e.posImpr, 1) : null,
  })).sort((a, b) => (b[orderBy] as number) - (a[orderBy] as number) || (b[other] as number) - (a[other] as number));
  const clicks = out.reduce((n, r) => n + r.clicks, 0);
  const impressions = out.reduce((n, r) => n + r.impressions, 0);
  const w = [...weeks].sort();
  return { weeks: { count: w.length, first: w[0] ?? null, last: w.at(-1) ?? null }, totals: { [label === "query" ? "queries" : "pages"]: out.length, clicks, impressions, ctr: ctrOf(clicks, impressions) }, rows: out };
}

/**
 * GetCrawlStats mixes two kinds of numbers in one daily row (checked on six sites, 2026-12-16): what
 * Bing did that day, and how many known pages are in a state on that day. Code2xx, Code301, Code302,
 * Code5xx, BlockedByRobotsTxt and AllOtherCodes barely move from one day to the next and never fall to
 * zero (a site Bing had fetched nothing from for six weeks still showed 250 under Code2xx, and one page
 * sat under Code5xx for 26 days with no crawl error on most of them), while CrawledPages, CrawlErrors,
 * Code4xx and ConnectionTimeout jump around and track each other. Adding the first kind up over a
 * window is meaningless (it gave 25,933 "2xx" for a 250-page site), so those are reported at both ends
 * of the window instead. DnsFailures and ContainsMalware were zero everywhere and are filed by meaning.
 */
const CRAWL_DAILY: [string, string][] = [
  ["CrawledPages", "crawledPages"], ["CrawlErrors", "crawlErrors"], ["Code4xx", "code4xx"], ["ConnectionTimeout", "connectionTimeout"], ["DnsFailures", "dnsFailures"],
];
const CRAWL_STATES: [string, string][] = [
  ["Code2xx", "code2xx"], ["Code301", "code301"], ["Code302", "code302"], ["Code5xx", "code5xx"],
  ["BlockedByRobotsTxt", "blockedByRobotsTxt"], ["ContainsMalware", "containsMalware"], ["AllOtherCodes", "allOtherCodes"],
];

/**
 * Daily crawl rows → totals of the per-day counts (zeros dropped, crawledPages always kept), the
 * running page counts at the start and end of the window (pageStates, index, inbound links), and a
 * compact daily series. Pure, for tests.
 */
export function summarizeCrawl(rows: Record<string, unknown>[], start: string, end: string) {
  const days = rows
    .map((r) => ({ r, date: bingDate(r.Date) }))
    .filter((x): x is { r: Record<string, unknown>; date: string } => Boolean(x.date) && x.date! >= start && x.date! <= end)
    .sort((a, b) => a.date.localeCompare(b.date));
  const num = (r: Record<string, unknown>, k: string) => (typeof r[k] === "number" ? (r[k] as number) : 0);
  const totals: Record<string, number> = {};
  for (const [src, name] of CRAWL_DAILY) {
    const n = days.reduce((s, d) => s + num(d.r, src), 0);
    if (n || name === "crawledPages") totals[name] = n;
  }
  const first = days[0], last = days.at(-1);
  const ends = (k: string) => ({ latest: num(last!.r, k), atStart: num(first!.r, k) });
  const pageStates: Record<string, { latest: number; atStart: number }> = {};
  if (last) for (const [src, name] of CRAWL_STATES) {
    const e = ends(src);
    if (e.latest || e.atStart) pageStates[name] = e;
  }
  return {
    days: { count: days.length, first: first?.date ?? null, last: last?.date ?? null },
    totals,
    pageStates,
    inIndex: last ? ends("InIndex") : null,
    inboundLinks: last ? ends("InLinks") : null,
    daily: days.map((d) => ({ date: d.date, crawled: num(d.r, "CrawledPages"), errors: num(d.r, "CrawlErrors"), inIndex: num(d.r, "InIndex") })),
  };
}

const IDLE_DAYS = 14;
const STALE_SITEMAP_DAYS = 30;

/**
 * Plain-language warnings read off a crawl summary: Bing stopped fetching (with or without errors),
 * the index lost a tenth of its pages, no sitemap, or a sitemap Bing has not read for a month. The
 * numbers are all in the reply already; a reader skimming a hundred daily rows misses them. Pure.
 */
export function crawlSignals(
  c: Pick<ReturnType<typeof summarizeCrawl>, "daily" | "inIndex" | "days">,
  sitemaps?: { url?: unknown; lastRead?: string | null }[],
  today?: string,
): string[] {
  const out: string[] = [];
  const d = c.daily;
  let idle = 0, idleErrors = 0;
  for (let i = d.length - 1; i >= 0 && d[i].crawled === 0; i--) { idle++; if (d[i].errors > 0) idleErrors++; }
  if (idle >= IDLE_DAYS) {
    const since = `${d[d.length - idle].date}${idle === d.length ? " or earlier" : ""}`;
    out.push(idleErrors * 2 >= idle
      ? `Bing fetched no page on the last ${idle} days it reported (since ${since}) and logged crawl errors on ${idleErrors} of them: Bingbot probably cannot reach the site.`
      : `Bing fetched no page on the last ${idle} days it reported (since ${since}).`);
  }
  if (c.inIndex && c.inIndex.atStart >= 20) {
    const lost = c.inIndex.atStart - c.inIndex.latest;
    if (lost >= 10 && lost / c.inIndex.atStart >= 0.1) {
      out.push(`Pages in Bing's index fell from ${c.inIndex.atStart} to ${c.inIndex.latest} (-${Math.round((100 * lost) / c.inIndex.atStart)}%) between ${c.days.first} and ${c.days.last}.`);
    }
  }
  if (sitemaps) {
    if (!sitemaps.length) out.push("No sitemap is registered with Bing (bing_submit_sitemap adds one).");
    else if (today) {
      const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - STALE_SITEMAP_DAYS * 86_400_000).toISOString().slice(0, 10);
      for (const f of sitemaps) {
        const read = typeof f.lastRead === "string" ? f.lastRead.slice(0, 10) : null;
        if (!read) out.push(`Bing has never read the sitemap ${String(f.url)}.`);
        else if (read < cutoff) out.push(`Bing last read the sitemap ${String(f.url)} on ${read} (bing_submit_sitemap resubmits it).`);
      }
    }
  }
  return out;
}

/** Bing's crawl-issue bit flags. The raw number is returned too, so an unknown bit is never lost. */
const ISSUE_FLAGS: [number, string][] = [
  [1, "Code301"], [2, "Code302"], [4, "Code4xx"], [8, "Code5xx"], [16, "BlockedByRobotsTxt"], [32, "ContainsMalware"],
  [64, "ImportantUrlBlockedByRobotsTxt"], [128, "DnsErrors"], [256, "TimeOutErrors"],
];
export function decodeIssues(v: unknown): string[] {
  if (typeof v === "string") return v.split(/[,\s]+/).filter(Boolean);
  if (typeof v !== "number") return [];
  return ISSUE_FLAGS.filter(([bit]) => (v & bit) !== 0).map(([, name]) => name);
}

export type BingUrlState = "unknown" | "notCrawled" | "empty" | "ok";

/**
 * What Bing holds for one URL, from GetUrlInfo. 'empty' was crawled but the stored copy has no bytes
 * (Bing's "View indexed page" shows it blank); 'notCrawled' is discovered but not fetched yet;
 * 'unknown' has neither date (Bing writes year 1 for "never"). The crawl date decides first: Bing
 * returns some crawled URLs without a discovery date. Pure, for tests.
 */
export function bingUrlState(info: Record<string, unknown> | null | undefined): BingUrlState {
  if (bingMs(info?.LastCrawledDate)) return typeof info?.DocumentSize === "number" && info.DocumentSize > 0 ? "ok" : "empty";
  return bingMs(info?.DiscoveryDate) ? "notCrawled" : "unknown";
}

type UrlRow = { url: string; error: string } | { url: string; state: BingUrlState; known: boolean; discovered: string | null; lastCrawled: string | null; httpStatus?: number; documentSize?: number; anchors: number; childUrls?: number };

/**
 * Bing rations GetUrlInfo per API key, in two layers (measured 2026-12). Ten calls are answered,
 * then ErrorCode 5 until a minute after the first of them. And after a few dozen lookups in a short
 * time it refuses for half an hour or longer (one call every 90 s was refused 17 times running),
 * whichever site or machine asks. The short back-off in
 * bingCall outlasts neither, so URL lookups pace themselves: wait for the minute to turn, and stop
 * at the second refusal in a row instead of knocking every few seconds.
 */
const URL_INFO_WINDOW_MS = 61_000;

/** When to try again after a refusal: when the minute that began at windowStart is over, or a full minute from now when its start is unknown. Pure, for tests. */
export function throttleWake(now: number, windowStart: number): number {
  return windowStart ? Math.max(now + 5_000, windowStart + URL_INFO_WINDOW_MS) : now + URL_INFO_WINDOW_MS;
}

const BING_RATION = "Bing rations URL lookups for the whole account: about 10 a minute, and after a few dozen it can refuse for half an hour or longer.";

/**
 * Status of each URL in order, until the deadline or until Bing refuses twice in a row. Returns the
 * rows it got (fewer than URLs when it stopped early; the caller reports the rest as not checked)
 * and whether Bing's refusals were what stopped it. A URL Bing answers with a real error (ErrorCode 2
 * for some) gets its own error instead of sinking the batch.
 */
async function urlRows(site: string, urls: string[], deadline: number): Promise<{ rows: UrlRow[]; refused: boolean }> {
  const rows: UrlRow[] = [];
  let windowStart = 0, refusals = 0;
  for (const url of urls) {
    for (;;) {
      try {
        const info = await bingCall<Record<string, unknown>>("GetUrlInfo", { siteUrl: site, url }, undefined, { retryThrottle: false });
        windowStart ||= Date.now();
        refusals = 0;
        const state = bingUrlState(info);
        rows.push({
          url, state,
          known: state !== "unknown",
          discovered: bingTime(info?.DiscoveryDate),
          lastCrawled: bingTime(info?.LastCrawledDate),
          httpStatus: (info?.HttpStatus as number) || undefined,
          documentSize: (info?.DocumentSize as number) || undefined,
          anchors: (info?.AnchorCount as number) || 0,
          childUrls: (info?.TotalChildUrlCount as number) || undefined,
        });
        break;
      } catch (e) {
        if (!(e instanceof BingThrottled)) { rows.push({ url, error: (e as Error).message }); break; }
        if (++refusals >= 2) return { rows, refused: true };
        const wake = throttleWake(Date.now(), windowStart);
        if (wake >= deadline) return { rows, refused: !rows.length };
        await sleep(wake - Date.now());
        windowStart = 0;
      }
    }
  }
  return { rows, refused: false };
}

/** Why a lookup stopped short, in words the caller can act on. Pure, for tests. */
export function stopNote(checked: number, left: number, refused: boolean, next: string): string {
  if (!left) return "";
  if (refused) return `${checked ? `Bing stopped answering after ${checked} URLs` : "Bing refused every lookup in this call"}. ${BING_RATION} Asking again within minutes does not help: come back later (another scan may also be using the allowance), then ${next}.`;
  return `${left} URLs not checked yet. ${BING_RATION} To continue, ${next} (a larger maxSeconds covers more per call).`;
}

/** Counts per state plus only the rows that need attention, for a sitemap-wide scan. Pure, for tests. */
export function summarizeUrlScan(rows: UrlRow[]) {
  const counts = { ok: 0, empty: 0, notCrawled: 0, unknown: 0, error: 0 };
  const problems: Record<string, unknown>[] = [];
  for (const r of rows) {
    if ("error" in r) { counts.error++; problems.push({ url: r.url, state: "error", error: r.error }); continue; }
    counts[r.state]++;
    if (r.state !== "ok") problems.push({ url: r.url, state: r.state, ...(r.discovered ? { discovered: r.discovered } : {}), ...(r.lastCrawled ? { lastCrawled: r.lastCrawled } : {}), ...(r.httpStatus ? { httpStatus: r.httpStatus } : {}) });
  }
  return { counts, problems };
}

type KeywordWeek = { Date?: string; Impressions?: number; BroadImpressions?: number };

/** A week's searches scaled to an average month (52 weeks / 12 months). */
const perMonth = (perWeek: number) => Math.round((perWeek * 52) / 12);

/** Middle value of a list (mean of the two middle ones when the count is even), rounded. */
const median = (ns: number[]) => {
  const s = [...ns].sort((a, b) => a - b), m = s.length >> 1;
  return s.length ? Math.round(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2) : 0;
};

/**
 * One week far above every other: at least 3× the second-highest week and 5× the median week, and
 * big enough to matter. Seen on a place name that ran one week at 400× its usual level, which lifted
 * its six-month average eighteenfold. A season is not a spike: its neighbouring weeks are high too.
 * Reports the week, how many times the median it was, and the monthly average without it.
 */
export function volumeSpike(weeks: { week: string; exact: number }[]): { week: string; exact: number; timesMedian: number; exactPerMonthWithout: number } | null {
  if (weeks.length < 6) return null;
  const sorted = [...weeks].sort((a, b) => b.exact - a.exact);
  const peak = sorted[0], second = sorted[1].exact, mid = Math.max(1, median(weeks.map((w) => w.exact)));
  if (peak.exact < 50 || peak.exact < 3 * second || peak.exact < 5 * mid) return null;
  const rest = weeks.reduce((n, w) => n + w.exact, 0) - peak.exact;
  return { week: peak.week, exact: peak.exact, timesMedian: Math.round(peak.exact / mid), exactPerMonthWithout: perMonth(rest / (weeks.length - 1)) };
}

/** What a keyword is ranked by: its total searches, with a spike week counted as an ordinary one. */
export const volumeRank = (k: { exact: number; medianExactPerWeek?: number; spike?: { exact: number } }) =>
  k.exact - (k.spike ? k.spike.exact - (k.medianExactPerWeek ?? 0) : 0);

/**
 * Bing's weekly search counts for one keyword (about six months of rows) → totals, per-week averages,
 * the median week, the peak week and a month-by-month series. Months are per-week averages rather
 * than sums, since a month holds four or five weekly rows and the first and last months are cut
 * short. The averages are plain means, so one runaway week inflates them: `spike` says when.
 */
export function summarizeKeywordVolume(keyword: string, rows: KeywordWeek[]) {
  const weeks = rows
    .map((r) => ({ week: bingDate(r.Date), exact: r.Impressions ?? 0, broad: r.BroadImpressions ?? 0 }))
    .filter((w): w is { week: string; exact: number; broad: number } => Boolean(w.week))
    .sort((a, b) => a.week.localeCompare(b.week));
  if (!weeks.length) return { keyword, weeks: 0, exact: 0, broad: 0, noData: true as const };
  const sum = (ws: typeof weeks, k: "exact" | "broad") => ws.reduce((n, w) => n + w[k], 0);
  const exact = sum(weeks, "exact"), broad = sum(weeks, "broad");
  const peak = weeks.reduce((best, w) => (w.exact > best.exact ? w : best), weeks[0]);
  const byMonth = new Map<string, typeof weeks>();
  for (const w of weeks) { const m = w.week.slice(0, 7); byMonth.set(m, [...(byMonth.get(m) ?? []), w]); }
  const last = weeks.slice(-4);
  const spike = volumeSpike(weeks);
  return {
    keyword,
    weeks: weeks.length, firstWeek: weeks[0].week, lastWeek: weeks.at(-1)!.week,
    exact, broad,
    exactPerWeek: Math.round(exact / weeks.length), broadPerWeek: Math.round(broad / weeks.length),
    exactPerMonth: perMonth(exact / weeks.length),
    medianExactPerWeek: median(weeks.map((w) => w.exact)),
    last4WeeksExactPerWeek: Math.round(sum(last, "exact") / last.length),
    peakWeek: { week: peak.week, exact: peak.exact },
    ...(spike ? { spike } : {}),
    months: [...byMonth].map(([month, ws]) => ({ month, weeks: ws.length, exactPerWeek: Math.round(sum(ws, "exact") / ws.length), broadPerWeek: Math.round(sum(ws, "broad") / ws.length) })),
  };
}

/** Bing's related searches for a keyword, largest first, without the keyword itself or repeats. */
export function relatedKeywordRows(keyword: string, rows: { Query?: string; Impressions?: number; BroadImpressions?: number }[], limit: number) {
  const self = keyword.trim().toLowerCase(), seen = new Set<string>();
  return rows
    .map((r) => ({ keyword: String(r.Query ?? "").trim(), exact: r.Impressions ?? 0, broad: r.BroadImpressions ?? 0 }))
    .filter((r) => { const k = r.keyword.toLowerCase(); if (!k || k === self || seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => b.exact - a.exact || b.broad - a.broad)
    .slice(0, limit);
}

/** Bing wants the country as 'gb' and the language as 'en-GB'; anything else is ErrorCode 8. */
export function bingMarket(country?: string, language?: string): { country?: string; language?: string } {
  const out: { country?: string; language?: string } = {};
  if (country?.trim()) out.country = country.trim().toLowerCase();
  if (language?.trim()) { const [l, c] = language.trim().split(/[-_]/); out.language = `${l.toLowerCase()}-${(c ?? "").toUpperCase()}`; }
  return out;
}

/** Pauses, in order, when Bing throttles keyword lookups. The block seen in use lasted well under a minute. */
export const KEYWORD_THROTTLE_WAITS_MS = [5_000, 10_000, 15_000, 20_000];

/**
 * Lets calls that Bing may throttle for a short while wait it out together. Every caller shares one
 * schedule of pauses: the first to be refused starts a pause, the others refused in the same moment
 * wait for that one instead of starting their own, and once the pauses are used up a refusal is final
 * for everyone, so a batch never waits longer than the schedule adds up to.
 */
export function throttleGate(waits: number[], isThrottled: (e: unknown) => boolean, sleepFn: (ms: number) => Promise<unknown> = sleep, now: () => number = Date.now) {
  let resumeAt = 0, pauses = 0, waitedMs = 0;
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    for (;;) {
      const wait = resumeAt - now();
      if (wait > 0) await sleepFn(wait);
      const tried = now();
      try { return await fn(); } catch (e) {
        if (!isThrottled(e)) throw e;
        if (resumeAt > tried) continue; // someone refused alongside us already started a pause
        if (pauses >= waits.length) throw e;
        waitedMs += waits[pauses];
        resumeAt = now() + waits[pauses++];
      }
    }
  }
  return { run, stats: () => ({ pauses, waitedSeconds: Math.round(waitedMs / 1000) }) };
}

/** Run fn over items, a few at a time, keeping the order. */
async function inBatches<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const feedRow = (f: Record<string, unknown>) => ({ url: f.Url, type: f.Type, status: f.Status, urlCount: f.UrlCount, submitted: bingTime(f.Submitted), lastRead: bingTime(f.LastCrawled) });
const sameUrl = (a: unknown, b: string) => { try { return new URL(String(a)).href === new URL(b).href; } catch { return false; } };

const siteParam = z.string().describe("Site, e.g. 'example.com', 'https://www.example.com/' or 'sc-domain:example.com' (matched to the Bing site; see bing_list_sites).");
const dateParam = (what: string) => z.string().describe(`${what}: YYYY-MM-DD, today, yesterday or NdaysAgo.`);

export function registerBingTools(server: McpServer) {
  server.registerTool(
    "bing_list_sites",
    {
      title: "List Bing Webmaster sites",
      description: "List the sites in the Bing Webmaster Tools account behind BING_WEBMASTER_API_KEY, with whether each is verified. Other bing_* tools accept these or the same site written as example.com or sc-domain:example.com.",
      inputSchema: {},
    },
    tool(async () => {
      siteCache = undefined;
      const sites = await userSites();
      return { sites: sites.map((s) => ({ url: s.Url, verified: s.IsVerified ?? null })) };
    }),
  );

  server.registerTool(
    "bing_search_performance",
    {
      title: "Bing search performance",
      description:
        "Clicks, impressions, CTR and position on Bing (web and Copilot/chat combined, as Bing reports them). dimension='date' is daily traffic (kept about a year); 'query' and 'page' sum Bing's weekly rows (about the last 3 months), and position is impression-weighted. Set page to get the queries for one URL. Bing has no AI-citation API; use gsc_* for Google.",
      inputSchema: {
        siteUrl: siteParam,
        dimension: z.enum(["date", "query", "page"]).default("query"),
        page: z.string().optional().describe("Only the queries that led to this exact URL (dimension='query')."),
        startDate: dateParam("Start").default("90daysAgo"),
        endDate: dateParam("End").default("today"),
        orderBy: z.enum(["clicks", "impressions"]).default("clicks"),
        limit: z.number().int().min(1).max(500).default(50).describe("Most query or page rows to return."),
      },
    },
    tool(async (a) => {
      const site = await resolveSite(a.siteUrl);
      const start = resolveDate(a.startDate), end = resolveDate(a.endDate);
      if (a.dimension === "date") {
        const rows = (await bingCall<{ Clicks: number; Impressions: number; Date: string }[]>("GetRankAndTrafficStats", { siteUrl: site })) ?? [];
        const days = rows
          .map((r) => ({ date: bingDate(r.Date), clicks: r.Clicks ?? 0, impressions: r.Impressions ?? 0 }))
          .filter((r): r is { date: string; clicks: number; impressions: number } => Boolean(r.date) && r.date! >= start && r.date! <= end)
          .sort((x, y) => x.date.localeCompare(y.date));
        const clicks = days.reduce((n, r) => n + r.clicks, 0), impressions = days.reduce((n, r) => n + r.impressions, 0);
        const all = rows.map((r) => bingDate(r.Date)).filter((d): d is string => Boolean(d)).sort();
        return {
          site, dimension: "date", startDate: start, endDate: end,
          dataAvailable: { first: all[0] ?? null, last: all.at(-1) ?? null },
          totals: { days: days.length, clicks, impressions, ctr: ctrOf(clicks, impressions) },
          rows: days,
        };
      }
      const label = a.dimension;
      let method = label === "query" ? "GetQueryStats" : "GetPageStats";
      const params: Record<string, string> = { siteUrl: site };
      if (label === "query" && a.page) { method = "GetPageQueryStats"; params.page = a.page; }
      const rows = (await bingCall<BingStatRow[]>(method, params)) ?? [];
      const agg = aggregateBingStats(rows, start, end, label, a.orderBy);
      return {
        site, dimension: label, ...(params.page ? { page: params.page } : {}),
        startDate: start, endDate: end, weeks: agg.weeks, totals: agg.totals,
        rows: agg.rows.slice(0, a.limit),
        ...(rows.length && !agg.rows.length ? { note: "Bing returned rows, but none fall in this date range; query and page data only go back about 3 months." } : {}),
        ...(!rows.length ? { note: params.page ? "Bing has no query rows for this exact URL; check it against dimension='page' first (trailing slash, language folder)." : "Bing has no query or page rows for this site yet (low traffic or a recently added site)." } : {}),
      };
    }),
  );

  server.registerTool(
    "bing_keyword_volume",
    {
      title: "Bing keyword search volume",
      description:
        "How often keywords are searched on Bing: about six months of weekly counts per keyword, as exact-match and broad (searches containing it), with per-week and per-month averages, the median week, the peak week and a month-by-month series for seasonality; one week far above the rest is flagged (spike), since it inflates the averages. Sizes the words keyword_suggest finds; needs no site. Bing searches only, a small share of Google's: compare keywords and seasons with each other, don't quote the numbers as total demand. related=true adds Bing's related searches with their volumes.",
      inputSchema: {
        keywords: z.array(z.string().trim().min(1).max(120)).min(1).max(20).describe("Keywords or phrases to size, as a searcher types them."),
        country: z.string().regex(/^[A-Za-z]{2}$/).optional().describe("Two-letter country, e.g. 'us', 'gb', 'es'. Omit for all countries."),
        language: z.string().regex(/^[A-Za-z]{2}[-_][A-Za-z]{2}$/).optional().describe("Language and market, e.g. 'en-US', 'en-GB', 'es-ES'. Omit for all languages."),
        related: z.boolean().default(false).describe("Also list Bing's related searches for each keyword (last 90 days), largest first. Loosely related: expect brands and, without a country, other languages."),
        relatedLimit: z.number().int().min(1).max(50).default(15).describe("Most related searches per keyword."),
      },
    },
    tool(async (a, extra) => {
      const market = bingMarket(a.country, a.language);
      const seen = new Set<string>();
      const keywords = a.keywords.filter((k) => !seen.has(k.toLowerCase()) && Boolean(seen.add(k.toLowerCase())));
      const relatedPeriod = { startDate: resolveDate("90daysAgo"), endDate: resolveDate("today") };
      const stop = heartbeat(extra, "Reading keyword volumes from Bing");
      try {
        // Many lookups in a row (about 100 within half a minute) get refused for some tens of seconds.
        // The gate waits that out; bingCall's own 2/4/8 s retries are off so the waiting happens once, here.
        const gate = throttleGate(KEYWORD_THROTTLE_WAITS_MS, (e) => e instanceof BingThrottled);
        const ask = <T>(method: string, params: Record<string, string | number>) => gate.run(() => bingCall<T>(method, params, undefined, { retryThrottle: false }));
        const fetchOne = async (keyword: string) => {
          const rows = (await ask<KeywordWeek[]>("GetKeywordStats", { q: keyword, ...market })) ?? [];
          const summary = summarizeKeywordVolume(keyword, rows);
          if (!a.related) return summary;
          const rel = (await ask<{ Query?: string; Impressions?: number; BroadImpressions?: number }[]>("GetRelatedKeywords", { q: keyword, ...market, ...relatedPeriod })) ?? [];
          return { ...summary, related: relatedKeywordRows(keyword, rel, a.relatedLimit) };
        };
        // The first keyword goes alone and its failure fails the call: a missing key or a market Bing
        // does not know would fail every keyword the same way. After that, one bad keyword costs only itself.
        const first = await fetchOne(keywords[0]).catch((e: Error) => {
          const bad = /Parameter '(country|language)'/.exec(e.message)?.[1];
          throw bad ? new Error(`Bing does not accept this ${bad}. Use a two-letter country (us, gb, es, de, mx) and a language-market pair (en-US, en-GB, es-ES, de-DE), or omit both for worldwide numbers.`) : e;
        });
        const rest = await inBatches(keywords.slice(1), 4, (k) => fetchOne(k).catch((e: Error) => ({ keyword: k, weeks: 0, exact: 0, broad: 0, error: e.message })));
        const rows = [first, ...rest].sort((x, y) => volumeRank(y) - volumeRank(x) || y.broad - x.broad);
        const empty = rows.filter((r) => "noData" in r).length, spiked = rows.filter((r) => "spike" in r).length;
        const notes = [
          empty ? `${empty} of ${rows.length} keywords have no Bing data in this market: too few searches to report, not necessarily zero. Try a shorter phrase, another market, or omit country and language.` : "",
          spiked ? `${spiked} of ${rows.length} keywords had one week far above every other (see spike): their averages overstate a normal week, so quote medianExactPerWeek or spike.exactPerMonthWithout for them.` : "",
          gate.stats().pauses ? `Bing throttled these lookups and the call waited ${gate.stats().waitedSeconds} s for it to lift; leave a minute between large batches.` : "",
        ].filter(Boolean);
        return {
          market: { country: market.country ?? "all", language: market.language ?? "all" },
          source: "Bing searches only",
          ...(a.related ? { relatedPeriod: { ...relatedPeriod, counts: "totals for the period, not per week" } } : {}),
          keywords: rows,
          ...(notes.length ? { note: notes.join(" ") } : {}),
        };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "bing_crawl_status",
    {
      title: "Bing crawl and index status",
      description: "How Bingbot sees a site over the last N days: signals (crawl stopped, index shrinking, missing or stale sitemap), totals of daily counts (pages crawled, errors, 4xx), pageStates (Bing's running count of known pages by last response: 2xx, 301, 5xx, robots-blocked; start vs end, not addable across days), pages in the index and inbound links (start vs end), URLs with crawl issues, sitemaps with status, URL count and last read, top pages by inbound links, URL submission quota. Stale sitemap: bing_submit_sitemap. Changed URLs: indexnow_submit.",
      inputSchema: {
        siteUrl: siteParam,
        days: z.number().int().min(1).max(180).default(30).describe("Look-back window for the crawl statistics."),
      },
    },
    tool(async (a) => {
      const site = await resolveSite(a.siteUrl);
      const end = resolveDate("today"), start = resolveDate(`${a.days}daysAgo`);
      const [crawl, issues, feeds, quota, links] = await Promise.all([
        bingCall<Record<string, unknown>[]>("GetCrawlStats", { siteUrl: site }),
        bingCall<Record<string, unknown>[]>("GetCrawlIssues", { siteUrl: site }),
        bingCall<Record<string, unknown>[]>("GetFeeds", { siteUrl: site }),
        bingCall<{ DailyQuota?: number; MonthlyQuota?: number }>("GetUrlSubmissionQuota", { siteUrl: site }).catch(() => null),
        bingCall<{ Links?: { Url?: string; Count?: number }[]; TotalPages?: number }>("GetLinkCounts", { siteUrl: site, page: 0 }).catch(() => null),
      ]);
      const issueRows = (issues ?? []).map((r) => ({
        url: r.Url as string,
        httpCode: (r.HttpCode as number) || undefined,
        issues: decodeIssues(r.Issues),
        issueFlags: r.Issues,
        inLinks: r.InLinks as number | undefined,
      }));
      const summary = summarizeCrawl(crawl ?? [], start, end);
      const sitemaps = (feeds ?? []).map(feedRow);
      return {
        site,
        signals: crawlSignals(summary, sitemaps, end),
        crawl: summary,
        crawlIssues: { count: issueRows.length, urls: issueRows.slice(0, 100) },
        sitemaps,
        inboundLinksByPage: links ? { pagesOfResults: links.TotalPages ?? 0, top: (links.Links ?? []).slice(0, 20).map((l) => ({ url: l.Url, links: l.Count })) } : null,
        urlSubmissionQuota: quota ? { daily: quota.DailyQuota, monthly: quota.MonthlyQuota } : null,
      };
    }),
  );

  server.registerTool(
    "bing_url_info",
    {
      title: "Bing URL status",
      description: "What Bing knows about URLs. With urls: per URL its state (ok, empty = crawled but the stored copy has no bytes, notCrawled, unknown = no record), when Bing found and last crawled it, size, anchors, and its Bing clicks and impressions over the roughly 3 months of page data Bing keeps. With sitemap: checks every URL in a sitemap and returns counts per state plus only the problem URLs. Bing rations these lookups (about 10 a minute, and after a few dozen it can refuse for half an hour or longer), so a call covers what fits in maxSeconds and returns nextOffset or notChecked for the rest. Push empty or unknown URLs with indexnow_submit.",
      inputSchema: {
        siteUrl: siteParam,
        urls: z.array(z.string().url()).min(1).max(20).optional().describe("Full URLs on that site."),
        sitemap: z.string().url().optional().describe("Instead of urls: a sitemap (index or file) whose URLs are all checked."),
        offset: z.number().int().min(0).default(0).describe("Sitemap scan: URL to start at (the nextOffset of the previous reply)."),
        maxSeconds: z.number().int().min(20).max(840).default(90).describe("Time budget. At best 10 URLs fit per minute (20 in the default 90 s); raise it to cover more of a sitemap in one call if the client waits that long."),
      },
    },
    tool(async (a, extra) => {
      if (Boolean(a.urls?.length) === Boolean(a.sitemap)) throw new Error("Give either urls or sitemap.");
      const deadline = Date.now() + a.maxSeconds * 1000;
      const site = await resolveSite(a.siteUrl);
      const stop = heartbeat(extra, "Asking Bing about each URL (it answers about 10 a minute)");
      try {
        if (a.sitemap) {
          const sm = await collectSitemapUrls(a.sitemap, { maxUrls: 5000 });
          const all = [...new Set(sm.urls.map((u) => u.loc))];
          const failed = sm.sitemaps.filter((x) => x.type === "error");
          if (!all.length) throw new Error(`No URLs found in ${a.sitemap}${failed.length ? ` (${failed[0].error})` : ""}.`);
          const host = siteKey(site)!.host;
          const onSite = all.filter((u) => siteKey(u)?.host === host);
          const { rows, refused } = await urlRows(site, onSite.slice(a.offset), deadline);
          const { counts, problems } = summarizeUrlScan(rows);
          const next = a.offset + rows.length;
          const left = onSite.length - next;
          const why = stopNote(rows.length, left, refused, `call again with offset=${next}`);
          return {
            site, sitemap: a.sitemap, urlsInSitemap: all.length,
            ...(onSite.length !== all.length ? { skippedOtherHosts: all.length - onSite.length } : {}),
            ...(failed.length ? { sitemapErrors: failed.map((x) => ({ url: x.url, error: x.error })) } : {}),
            scanned: { offset: a.offset, count: rows.length },
            nextOffset: left > 0 ? next : undefined,
            counts, problems,
            note: `${why ? `${why} ` : ""}empty: Bing crawled the URL but its stored copy has no bytes. unknown: Bing has no record of it. notCrawled: discovered, not fetched yet.`,
          };
        }
        const urls = a.urls!;
        // Bing's per-URL traffic call answers 0/0 even for pages with hundreds of impressions, so take
        // the numbers from the page report instead (all the weeks Bing keeps, about 3 months).
        const pageRows = await bingCall<BingStatRow[]>("GetPageStats", { siteUrl: site }).catch(() => null);
        const traffic = pageRows ? new Map(aggregateBingStats(pageRows, "0000-01-01", "9999-12-31", "page").rows.map((r) => [r.page as string, r])) : null;
        const { rows, refused } = await urlRows(site, urls, deadline);
        const notChecked = urls.slice(rows.length);
        return {
          site, ...(traffic ? { searchPeriod: "the weeks of page data Bing keeps (about 3 months)" } : {}),
          urls: rows.map((row) => {
            if ("error" in row) return row;
            const t = traffic?.get(row.url);
            return { ...row, search: traffic ? { clicks: t?.clicks ?? 0, impressions: t?.impressions ?? 0, position: t?.position ?? null } : null };
          }),
          ...(notChecked.length ? { notChecked, note: stopNote(rows.length, notChecked.length, refused, "call again with the notChecked URLs") } : {}),
        };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "bing_submit_sitemap",
    {
      title: "Submit a sitemap to Bing",
      description: "Submit or resubmit a sitemap (or RSS/Atom feed) to Bing Webmaster Tools. Resubmitting makes Bing read again a sitemap it stopped fetching (an old lastRead in bing_crawl_status). For Google use gsc_submit_sitemap; to push individual changed URLs use indexnow_submit.",
      inputSchema: {
        siteUrl: siteParam,
        sitemapUrl: z.string().url().describe("Full sitemap URL on that site, e.g. 'https://example.com/sitemap-index.xml'."),
        dryRun: z.boolean().default(false).describe("Report what Bing has for this sitemap and what would be sent, without submitting."),
      },
    },
    tool(async (a) => {
      const site = await resolveSite(a.siteUrl);
      if (siteKey(a.sitemapUrl)?.host !== siteKey(site)!.host) throw new Error(`${a.sitemapUrl} is not on ${site}; Bing only accepts a sitemap hosted on the site it is submitted for.`);
      const feeds = async () => (await bingCall<Record<string, unknown>[]>("GetFeeds", { siteUrl: site })) ?? [];
      const before = await feeds();
      const current = before.find((f) => sameUrl(f.Url, a.sitemapUrl));
      // A sitemap that does not load would be registered all the same and then sit there as an error.
      const res = await fetchWithTimeout(a.sitemapUrl, {}, 20_000, { maxBytes: 20_000_000 });
      await res.arrayBuffer().catch(() => undefined);
      if (!res.ok) throw new Error(`${a.sitemapUrl} answers HTTP ${res.status}; fix the sitemap before submitting it to Bing.`);
      if (a.dryRun) {
        return { site, sitemapUrl: a.sitemapUrl, dryRun: true, action: current ? "would resubmit" : "would submit (new to Bing)", current: current ? feedRow(current) : null, knownSitemaps: before.map((f) => f.Url) };
      }
      await bingCall("SubmitFeed", {}, { siteUrl: site, feedUrl: a.sitemapUrl });
      const now = (await feeds()).find((f) => sameUrl(f.Url, a.sitemapUrl));
      return {
        site, sitemapUrl: a.sitemapUrl,
        action: current ? "resubmitted" : "submitted",
        before: current ? feedRow(current) : null,
        now: now ? feedRow(now) : null,
        note: "Bing reads a submitted sitemap within hours to a few days; check lastRead with bing_crawl_status.",
      };
    }),
  );
}
