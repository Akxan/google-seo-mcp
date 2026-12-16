/**
 * Bing Webmaster Tools (read-only), over the JSON endpoint of the Webmaster API with an API key.
 * One key covers every site verified in the Bing account; sites can be named the way Search Console
 * names them (sc-domain:example.com) and are matched to Bing's own URL form.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { envValue } from "../env.js";
import { resolveDate, round, tool } from "../util.js";
import { fetchWithTimeout } from "./web.js";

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

async function bingCall<T>(method: string, params: Record<string, string | number> = {}): Promise<T> {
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
      res = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } }, 30_000);
    } catch (e) {
      throw new Error(hide(`Bing Webmaster API ${method} could not be reached: ${(e as Error).message}`));
    }
    const text = await res.text();
    let body: { d?: T; ErrorCode?: number; Message?: string } | undefined;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (res.ok && !body?.ErrorCode) return (body && "d" in body ? body.d : body) as T;
    if ((body?.ErrorCode === 4 || body?.ErrorCode === 5) && attempt < 3) { await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt)); continue; }
    throw new Error(hide(bingErrorMessage(method, res.status, body, text)));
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

const CRAWL_COUNTERS: [string, string][] = [
  ["CrawledPages", "crawledPages"], ["CrawlErrors", "crawlErrors"], ["Code2xx", "code2xx"], ["Code301", "code301"], ["Code302", "code302"],
  ["Code4xx", "code4xx"], ["Code5xx", "code5xx"], ["BlockedByRobotsTxt", "blockedByRobotsTxt"], ["DnsFailures", "dnsFailures"],
  ["ConnectionTimeout", "connectionTimeout"], ["ContainsMalware", "containsMalware"], ["AllOtherCodes", "allOtherCodes"],
];

/**
 * Daily crawl rows → window totals (zeros dropped, crawledPages always kept), pages in the index and
 * inbound links at the start and end of the window, and a compact daily series. Pure, for tests.
 */
export function summarizeCrawl(rows: Record<string, unknown>[], start: string, end: string) {
  const days = rows
    .map((r) => ({ r, date: bingDate(r.Date) }))
    .filter((x): x is { r: Record<string, unknown>; date: string } => Boolean(x.date) && x.date! >= start && x.date! <= end)
    .sort((a, b) => a.date.localeCompare(b.date));
  const num = (r: Record<string, unknown>, k: string) => (typeof r[k] === "number" ? (r[k] as number) : 0);
  const totals: Record<string, number> = {};
  for (const [src, name] of CRAWL_COUNTERS) {
    const n = days.reduce((s, d) => s + num(d.r, src), 0);
    if (n || name === "crawledPages") totals[name] = n;
  }
  const first = days[0], last = days.at(-1);
  return {
    days: { count: days.length, first: first?.date ?? null, last: last?.date ?? null },
    totals,
    inIndex: last ? { latest: num(last.r, "InIndex"), atStart: num(first!.r, "InIndex") } : null,
    inboundLinks: last ? { latest: num(last.r, "InLinks"), atStart: num(first!.r, "InLinks") } : null,
    daily: days.map((d) => ({ date: d.date, crawled: num(d.r, "CrawledPages"), errors: num(d.r, "CrawlErrors"), inIndex: num(d.r, "InIndex") })),
  };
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
    "bing_crawl_status",
    {
      title: "Bing crawl and index status",
      description: "How Bingbot sees a site: pages crawled and HTTP outcomes over the last N days, pages in Bing's index and inbound links (start vs end), URLs with crawl issues, sitemaps Bing knows with status, URL count and last read, the top pages by inbound links, and the URL submission quota. To notify Bing of changed URLs use indexnow_submit.",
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
      return {
        site,
        crawl: summarizeCrawl(crawl ?? [], start, end),
        crawlIssues: { count: issueRows.length, urls: issueRows.slice(0, 100) },
        sitemaps: (feeds ?? []).map((f) => ({ url: f.Url, type: f.Type, status: f.Status, urlCount: f.UrlCount, submitted: bingTime(f.Submitted), lastRead: bingTime(f.LastCrawled) })),
        inboundLinksByPage: links ? { pagesOfResults: links.TotalPages ?? 0, top: (links.Links ?? []).slice(0, 20).map((l) => ({ url: l.Url, links: l.Count })) } : null,
        urlSubmissionQuota: quota ? { daily: quota.DailyQuota, monthly: quota.MonthlyQuota } : null,
      };
    }),
  );

  server.registerTool(
    "bing_url_info",
    {
      title: "Bing URL status",
      description: "What Bing knows about specific URLs: whether it has discovered them, when it first found and last crawled each, size, anchors pointing at it, and their Bing clicks and impressions over the roughly 3 months of page data Bing keeps. known=false means Bing has never seen the URL (submit it with indexnow_submit).",
      inputSchema: {
        siteUrl: siteParam,
        urls: z.array(z.string().url()).min(1).max(20).describe("Full URLs on that site."),
      },
    },
    tool(async (a) => {
      const site = await resolveSite(a.siteUrl);
      // Bing's per-URL traffic call answers 0/0 even for pages with hundreds of impressions, so take
      // the numbers from the page report instead (all the weeks Bing keeps, about 3 months).
      const pageRows = await bingCall<BingStatRow[]>("GetPageStats", { siteUrl: site }).catch(() => null);
      const traffic = pageRows ? new Map(aggregateBingStats(pageRows, "0000-01-01", "9999-12-31", "page").rows.map((r) => [r.page as string, r])) : null;
      const out = [];
      // Two at a time keeps clear of Bing's per-host throttle (bingCall still backs off if it trips).
      for (let i = 0; i < a.urls.length; i += 2) {
        out.push(...(await Promise.all(a.urls.slice(i, i + 2).map(async (url) => {
          // One bad URL (Bing answers some with ErrorCode 2) must not sink the others.
          let info: Record<string, unknown>;
          try { info = await bingCall<Record<string, unknown>>("GetUrlInfo", { siteUrl: site, url }); }
          catch (e) { return { url, error: (e as Error).message }; }
          const t = traffic?.get(url);
          const discovered = bingTime(info?.DiscoveryDate);
          return {
            url,
            known: Boolean(discovered),
            discovered,
            lastCrawled: bingTime(info?.LastCrawledDate),
            httpStatus: (info?.HttpStatus as number) || undefined,
            documentSize: (info?.DocumentSize as number) || undefined,
            anchors: (info?.AnchorCount as number) || 0,
            childUrls: (info?.TotalChildUrlCount as number) || undefined,
            search: traffic ? { clicks: t?.clicks ?? 0, impressions: t?.impressions ?? 0, position: t?.position ?? null } : null,
          };
        }))));
      }
      return { site, ...(traffic ? { searchPeriod: "the weeks of page data Bing keeps (about 3 months)" } : {}), urls: out };
    }),
  );
}
