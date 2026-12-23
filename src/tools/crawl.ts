/**
 * Site-wide checks: site_crawl, hreflang_check, compare_pages, social_preview_check, keyword_suggest.
 */
import { z } from "zod";
import { findIn, loadHtml, removeAll } from "../html.js";
import { imageSize, disableTypes } from "image-size";

// GHSA-w3rx-r6r6-pgpr / GHSA-5p2g-fcmc-qvqq: the ICNS, JXL and HEIF parsers can loop forever on crafted input.
// og:image bytes come from third-party hosts, so those parsers stay off until a fixed release exists.
disableTypes(["icns", "jxl", "jxl-stream", "heif"]);
import type { McpServer } from "@modelcontextprotocol/server";
import { heartbeat, round, tool } from "../util.js";
import { contentWords, isQuestion } from "../text.js";
import { auditPage, collectSitemapUrls, fetchWithTimeout, parseLinkHeader, parseRobots, robotsAllows } from "./web.js";

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); } }));
  return out;
}

/** Dedupe key: no hash, no trailing slash. Never fetch this form; fetch the URL as found. */
export function normalizeUrl(u: string): string {
  const x = new URL(u);
  x.hash = "";
  if (x.pathname.length > 1) x.pathname = x.pathname.replace(/\/+$/, "");
  return x.toString();
}
export function cleanUrl(u: string): string { const x = new URL(u); x.hash = ""; return x.toString(); }

/** One hreflang annotation plus where it was declared: "html", "header", "sitemap", or a "+"-joined combination. */
interface Alt { lang: string; href: string; source: string }

export function registerCrawlTools(server: McpServer) {
  server.registerTool(
    "site_crawl",
    {
      title: "Crawl the site and audit every page",
      description:
        "Breadth-first crawl of one host (respects robots.txt), auditing each page: status counts, broken links with referrers, redirect chains, duplicate titles/descriptions, missing title/description/H1, noindex, thin pages, images without alt, orphan pages, click depth and inbound links. 200 pages take 1-3 minutes.",
      inputSchema: {
        startUrl: z.string().url(),
        maxPages: z.number().int().min(1).max(500).default(150),
        concurrency: z.number().int().min(1).max(8).default(5),
        includeSitemap: z.boolean().default(true).describe("Also read the sitemap to detect orphan pages and seed the queue."),
        pathPrefix: z.string().optional().describe("Only crawl URLs whose path starts with this, e.g. '/blog/'."),
        includePages: z.boolean().default(false).describe("Include the per-page audit rows in the response (large)."),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "crawling");
      try {
        const start = cleanUrl(a.startUrl);
        const origin = new URL(start).origin;
        const host = new URL(start).hostname;
        let robots = { groups: [], sitemaps: [] as string[] } as ReturnType<typeof parseRobots>;
        try { const r = await fetchWithTimeout(`${origin}/robots.txt`); if (r.ok) robots = parseRobots(await r.text()); } catch { /* ignore */ }
        const sitemapUrls = new Set<string>();
        if (a.includeSitemap) {
          const sm = robots.sitemaps[0] ?? `${origin}/sitemap.xml`;
          try { for (const u of (await collectSitemapUrls(sm, { maxUrls: 5000 })).urls) sitemapUrls.add(u.loc); } catch { /* ignore */ }
        }
        const allowed = (u: string) => { const x = new URL(u); return x.hostname === host && /^https?:$/.test(x.protocol) && (!a.pathPrefix || x.pathname.startsWith(a.pathPrefix)) && robotsAllows(robots, u, "googlebot").allowed && !/\.(jpe?g|png|gif|webp|svg|pdf|zip|mp4|mp3|css|js|xml|ico|woff2?)$/i.test(x.pathname); };
        const depth = new Map<string, number>([[normalizeUrl(start), 0]]);
        const inlinks = new Map<string, Set<string>>();
        const queue: string[] = [start];
        const seen = new Set<string>([normalizeUrl(start)]);
        const pages: Record<string, unknown>[] = [];
        const linkStatus = new Map<string, number>();
        const brokenLinks: { url: string; status: number; foundOn: string }[] = [];
        const redirectChains: { url: string; hops: number; finalUrl: string; foundOn: string }[] = [];
        // seed from sitemap so unlinked pages still get crawled (depth = Infinity until linked)
        const sitemapKeys = new Set([...sitemapUrls].map(normalizeUrl));
        for (const u of sitemapUrls) if (!seen.has(normalizeUrl(u)) && allowed(u)) { seen.add(normalizeUrl(u)); queue.push(u); }
        let processed = 0;
        while (queue.length && processed < a.maxPages) {
          const batch = queue.splice(0, Math.min(a.concurrency, a.maxPages - processed));
          processed += batch.length;
          await mapLimit(batch, a.concurrency, async (url) => {
            try {
              const r = await auditPage(url, { maxHeadings: 0, maxImagesMissingAlt: 0, keepHtml: true });
              const finalUrl = cleanUrl(r.finalUrl);
              const finalKey = normalizeUrl(finalUrl);
              linkStatus.set(url, r.status);
              const key = normalizeUrl(url);
              if (r.redirectChain.length) redirectChains.push({ url, hops: r.redirectChain.length, finalUrl, foundOn: [...(inlinks.get(key) ?? [])][0] ?? "(seed)" });
              if (r.status >= 400) { for (const ref of inlinks.get(key) ?? ["(seed)"]) brokenLinks.push({ url, status: r.status, foundOn: ref }); return; }
              if (!/text\/html/.test(r.contentType ?? "")) return;
              if (finalKey !== key && seen.has(finalKey) && r.redirectChain.length) return; // redirected onto a page crawled separately
              const d = depth.get(key) ?? Infinity;
              // discover links (from the HTML auditPage already fetched, instead of downloading the page again)
              const $ = loadHtml(r.html ?? "");
              const found = new Set<string>();
              $("a[href]").each((_, el) => { try { const u = cleanUrl(new URL($(el).attr("href")!, finalUrl).toString()); if (allowed(u)) found.add(u); } catch { /* ignore */ } });
              for (const u of found) {
                const k = normalizeUrl(u);
                if (!inlinks.has(k)) inlinks.set(k, new Set());
                inlinks.get(k)!.add(finalUrl);
                if (!depth.has(k) || depth.get(k)! > d + 1) depth.set(k, d + 1);
                if (!seen.has(k)) { seen.add(k); queue.push(u); }
              }
              pages.push({ url: finalUrl, status: r.status, title: r.title.text, titleLength: r.title.length, description: r.metaDescription.text, descriptionLength: r.metaDescription.length, canonical: r.canonical, noindex: /noindex/i.test(r.robots.meta ?? "") || /noindex/i.test(r.robots.header ?? ""), h1Count: r.headings.h1Count, wordCount: r.wordCount, imagesMissingAlt: r.images.missingAlt, internalLinks: r.links.internal, externalLinks: r.links.external, schema: r.structuredData, issues: r.issues.filter((i) => i.severity !== "info").map((i) => i.message), inSitemap: sitemapKeys.has(finalKey) });
            } catch (e) { pages.push({ url, error: (e as Error).message }); }
          });
        }
        const ok = pages.filter((p) => !p.error) as { url: string; title: string; description: string; noindex: boolean; h1Count: number; wordCount: number; imagesMissingAlt: number; inSitemap: boolean; canonical: string | null; status: number }[];
        const dup = (key: "title" | "description") => { const m = new Map<string, string[]>(); for (const p of ok) if (p[key]) m.set(p[key], [...(m.get(p[key]) ?? []), p.url]); return [...m.entries()].filter(([, v]) => v.length > 1).map(([value, urls]) => ({ [key]: value, urls })); };
        const crawledSet = new Set(ok.map((p) => normalizeUrl(p.url)));
        const orphans = [...sitemapUrls].filter((u) => !inlinks.has(normalizeUrl(u)) && normalizeUrl(u) !== normalizeUrl(start));
        const statusCounts: Record<string, number> = {};
        for (const [, st] of linkStatus) statusCounts[String(st)] = (statusCounts[String(st)] ?? 0) + 1;
        const inlinkCounts = ok.map((p) => ({ url: p.url, inlinks: inlinks.get(normalizeUrl(p.url))?.size ?? 0, depth: depth.get(normalizeUrl(p.url)) ?? null })).sort((x, y) => x.inlinks - y.inlinks);
        return {
          startUrl: start,
          crawled: pages.length,
          discovered: seen.size,
          notCrawled: queue.length,
          sitemapUrls: sitemapUrls.size,
          statusCounts,
          brokenInternalLinks: brokenLinks.slice(0, 200),
          redirectChains: redirectChains.filter((r) => r.hops >= 1).slice(0, 200),
          duplicateTitles: dup("title"),
          duplicateDescriptions: dup("description"),
          missingTitle: ok.filter((p) => !p.title).map((p) => p.url),
          missingDescription: ok.filter((p) => !p.description).map((p) => p.url),
          missingH1: ok.filter((p) => p.h1Count === 0).map((p) => p.url),
          multipleH1: ok.filter((p) => p.h1Count > 1).map((p) => p.url),
          noindexPages: ok.filter((p) => p.noindex).map((p) => p.url),
          thinPages: ok.filter((p) => p.wordCount < 300 && !p.noindex).map((p) => ({ url: p.url, words: p.wordCount })),
          canonicalMismatch: ok.filter((p) => p.canonical && normalizeUrl(p.canonical) !== normalizeUrl(p.url)).map((p) => ({ url: p.url, canonical: p.canonical })),
          imagesMissingAltTotal: ok.reduce((s, p) => s + p.imagesMissingAlt, 0),
          // Pages left in the queue may be the ones linking to these, so a truncated crawl cannot call them orphans.
          orphanPages: queue.length ? undefined : orphans.slice(0, 200),
          orphanPagesNote: queue.length && orphans.length ? `Not reported: the crawl stopped at maxPages with ${queue.length} URLs left, so ${orphans.length} sitemap URLs without an inbound link may be linked from pages not crawled. Raise maxPages to check them.` : undefined,
          crawledNotInSitemap: a.includeSitemap && sitemapUrls.size ? ok.filter((p) => !p.inSitemap && !p.noindex).map((p) => p.url).slice(0, 200) : undefined,
          leastLinkedPages: inlinkCounts.slice(0, 20),
          deepestPages: [...inlinkCounts].filter((x) => x.depth != null).sort((x, y) => (y.depth as number) - (x.depth as number)).slice(0, 10),
          pages: a.includePages ? pages : undefined,
          crawledUrls: crawledSet.size,
        };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "hreflang_check",
    {
      title: "hreflang / multilingual consistency check",
      description:
        "For a page (or a sitemap sample), read its hreflang alternates from all three places the spec allows - HTML <link rel=alternate>, the HTTP Link: header, and xhtml:link entries in the XML sitemap (used by several WordPress multilingual plugins) - and verify: every alternate URL is reachable, points back (reciprocal) to the source, has a self-referencing entry, uses valid language-region codes, has an x-default, and that canonicals do not contradict the alternates. Also compares <html lang> with the declared hreflang and says which source each annotation came from.",
      inputSchema: {
        urls: z.array(z.string().url()).max(30).optional(),
        sitemapUrl: z.string().url().optional().describe("Sitemap to sample pages from when urls[] is omitted; it is always also read for xhtml:link hreflang annotations."),
        sampleSize: z.number().int().min(1).max(30).default(10),
      },
    },
    tool(async (a, extra) => {
      const stop = heartbeat(extra, "checking hreflang alternates");
      try {
      let urls = a.urls ?? [];
      // The sitemap is a first-class hreflang source, so read it whenever it is given, not only for sampling.
      const sitemapAlternates = new Map<string, Alt[]>();
      let sitemapEntries = 0;
      if (a.sitemapUrl) {
        const all = (await collectSitemapUrls(a.sitemapUrl, { maxUrls: 5000 })).urls;
        for (const u of all) {
          if (!u.alternates?.length) continue;
          sitemapEntries++;
          try { sitemapAlternates.set(normalizeUrl(u.loc), u.alternates.map((x) => ({ lang: x.hreflang, href: normalizeUrl(new URL(x.href, u.loc).toString()), source: "sitemap" as const }))); } catch { /* skip unparsable href */ }
        }
        if (!urls.length) { const locs = all.map((u) => u.loc); const step = Math.max(1, Math.floor(locs.length / a.sampleSize)); urls = locs.filter((_, i) => i % step === 0).slice(0, a.sampleSize); }
      }
      if (!urls.length) throw new Error("Provide urls[] or sitemapUrl.");
      const cache = new Map<string, { status: number; alternates: Alt[]; canonical: string | null; htmlLang: string | null }>();
      const read = async (url: string) => {
        const key = normalizeUrl(url);
        const fromSitemap = sitemapAlternates.get(key) ?? [];
        if (cache.has(key)) return cache.get(key)!;
        const abs = (href: string) => { try { return normalizeUrl(new URL(href, url).toString()); } catch { return null; } };
        try {
          const res = await fetchWithTimeout(url);
          const $ = loadHtml(await res.text());
          const fromHtml = $('link[rel~="alternate"][hreflang]').toArray().map((el) => ({ lang: ($(el).attr("hreflang") ?? "").trim().toLowerCase(), href: abs($(el).attr("href") ?? "") }));
          // RFC 8288 Link header: <https://example.com/en/>; rel="alternate"; hreflang="en"
          const fromHeader = parseLinkHeader(res.headers.get("link")).filter((l) => /(^|\s)alternate(\s|$)/i.test(l.params.rel ?? "") && l.params.hreflang).map((l) => ({ lang: l.params.hreflang.trim().toLowerCase(), href: abs(l.url) }));
          const merge = (list: { lang: string; href: string | null }[], source: string): Alt[] => list.filter((x) => x.href && x.lang).map((x) => ({ lang: x.lang, href: x.href!, source }));
          const alternates: Alt[] = [];
          for (const alt of [...merge(fromHtml, "html"), ...merge(fromHeader, "header"), ...fromSitemap]) {
            const dup = alternates.find((x) => x.lang === alt.lang && x.href === alt.href);
            if (dup) dup.source = dup.source === alt.source ? dup.source : `${dup.source}+${alt.source}`;
            else alternates.push({ ...alt });
          }
          const canonical = $('link[rel="canonical"]').attr("href") ? abs($('link[rel="canonical"]').attr("href")!) : null;
          const entry = { status: res.status, alternates, canonical, htmlLang: $("html").attr("lang")?.toLowerCase() ?? null };
          cache.set(key, entry);
          return entry;
        } catch { const entry = { status: 0, alternates: fromSitemap, canonical: null, htmlLang: null }; cache.set(key, entry); return entry; }
      };
      const LANG_RE = /^(x-default|[a-z]{2,3}(-[a-z]{2}|-[0-9]{3}|-[a-z]{4})?)$/;
      const results = await mapLimit(urls, 4, async (url) => {
        const src = await read(url);
        const self = normalizeUrl(url);
        const problems: string[] = [];
        const sources = [...new Set(src.alternates.flatMap((x) => x.source.split("+")))];
        if (!src.alternates.length) return { url, alternates: 0, sources, problems: ["No hreflang annotations in the HTML, the Link header or the sitemap (fine for single-language sites)"] };
        if (!src.alternates.some((x) => x.href === self || x.href === src.canonical)) problems.push("Missing self-referencing hreflang");
        if (!src.alternates.some((x) => x.lang === "x-default")) problems.push("No x-default entry");
        for (const alt of src.alternates) if (!LANG_RE.test(alt.lang)) problems.push(`Invalid hreflang code '${alt.lang}'`);
        if (src.canonical && src.canonical !== self) problems.push(`Canonical (${src.canonical}) differs from URL; hreflang on a canonicalized page is ignored`);
        if (sources.length === 1 && sources[0] === "sitemap") problems.push("hreflang only in the XML sitemap: valid for Google, but link tags in the HTML are checked by more tools and survive sitemap regeneration");
        const langs = src.alternates.map((x) => x.lang.split("-")[0]).filter((l) => l !== "x");
        if (src.htmlLang && !langs.includes(src.htmlLang.split("-")[0])) problems.push(`<html lang="${src.htmlLang}"> not among declared hreflang languages`);
        const alternates = await mapLimit(src.alternates, 4, async (alt) => {
          const t = await read(alt.href);
          const reciprocal = t.alternates.some((x) => x.href === self || (src.canonical && x.href === src.canonical));
          const issues: string[] = [];
          if (t.status !== 200) issues.push(`HTTP ${t.status}`);
          else if (!reciprocal && alt.href !== self) issues.push("does not link back (non-reciprocal)");
          if (t.canonical && t.canonical !== alt.href) issues.push(`alternate canonicalizes elsewhere (${t.canonical})`);
          return { lang: alt.lang, href: alt.href, source: alt.source, status: t.status, reciprocal, issues };
        });
        const langCount = new Map<string, number>();
        for (const x of src.alternates) langCount.set(x.lang, (langCount.get(x.lang) ?? 0) + 1);
        for (const [l, n] of langCount) if (n > 1) problems.push(`hreflang '${l}' declared ${n} times`);
        return { url, htmlLang: src.htmlLang, canonical: src.canonical, alternates: alternates.length, sources, problems, alternateDetails: alternates.filter((x) => x.issues.length) };
      });
      return { checked: results.length, sitemapUrlsWithAlternates: a.sitemapUrl ? sitemapEntries : undefined, pagesWithProblems: results.filter((r) => r.problems.length || (r.alternateDetails?.length ?? 0) > 0).length, results };
      } finally { stop(); }
    }),
  );

  server.registerTool(
    "compare_pages",
    {
      title: "Compare your page with competitor pages",
      description:
        "Audit several URLs (yours plus pages ranking above you) side by side: word count, title/description, heading counts and outline, lists/tables, images, internal/external links, schema types, fetch time, HTML size. Also extracts the most frequent content terms of each page and lists terms competitors use that your page lacks (content-gap hint).",
      inputSchema: {
        yourUrl: z.string().url(),
        competitorUrls: z.array(z.string().url()).min(1).max(6),
        gapTerms: z.number().int().min(0).max(60).default(25),
      },
    },
    tool(async (a) => {
      const urls = [a.yourUrl, ...a.competitorUrls];
      const STOP = new Set("the a an of in on to for and or is are with from by at as vs it this that these those you your we our they their be been was were will can not no yes more most very also than then so if but about into over after before up down out all any each other such only own same too just de la el los las en y o del al un una para con por que es se su lo mi tu sus le les como más pero sin sobre entre hasta desde este esta estos estas ese esa eso también muy ya son fue han hay está están puede pueden".split(" "));
      const rows = await mapLimit(urls, 4, async (url) => {
        try {
          const r = await auditPage(url, { maxHeadings: 40, maxImagesMissingAlt: 0, keepHtml: true });
          const $ = loadHtml(r.html ?? "");
          removeAll($("script, style, nav, header, footer, noscript"));
          const $main = $("main, article").first().length ? $("main, article").first() : $("body");
          const text = $main.text().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, " ");
          const freq = new Map<string, number>();
          // contentWords splits Chinese/Japanese into bigrams, which are kept even though they are short.
          for (const w of contentWords(text)) if ((w.length > 3 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w)) && !STOP.has(w) && !/^\d+$/.test(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
          const terms = [...freq.entries()].sort((x, y) => y[1] - x[1]).slice(0, 80);
          const blocked = r.wordCount < 60 && /checking your browser|just a moment|verify you are human|access denied|enable javascript and cookies/i.test($("body").text());
          return { url, status: r.status, blocked: blocked || undefined, note: blocked ? "Anti-bot page returned instead of content; word counts and terms are not meaningful" : undefined, title: r.title.text, titleLength: r.title.length, descriptionLength: r.metaDescription.length, wordCount: r.wordCount, h1: r.headings.h1Count, h2: r.headings.h2Count, h3: r.headings.h3Count, lists: findIn($, $main, "ul, ol").length, tables: findIn($, $main, "table").length, images: r.images.total, internalLinks: r.links.internal, externalLinks: r.links.external, schema: r.structuredData, fetchMs: r.fetchMs, htmlKB: Math.round(r.htmlBytes / 1024), outline: r.headings.outline.map((h) => `${h.tag}: ${h.text}`), terms: Object.fromEntries(terms) };
        } catch (e) { return { url, error: (e as Error).message }; }
      });
      const yours = rows[0] as { terms?: Record<string, number>; wordCount?: number };
      const yourTerms = new Set(Object.keys(yours.terms ?? {}));
      const gap = new Map<string, { competitors: number; total: number }>();
      for (const c of rows.slice(1)) if (!(c as { blocked?: boolean }).blocked) for (const [t, n] of Object.entries((c as { terms?: Record<string, number> }).terms ?? {})) if (!yourTerms.has(t)) { const g = gap.get(t) ?? { competitors: 0, total: 0 }; g.competitors++; g.total += n; gap.set(t, g); }
      const gapTerms = [...gap.entries()].sort((x, y) => y[1].competitors - x[1].competitors || y[1].total - x[1].total).slice(0, a.gapTerms).map(([term, g]) => ({ term, usedByCompetitors: g.competitors, occurrences: g.total }));
      const compWords = rows.slice(1).filter((r) => !(r as { blocked?: boolean }).blocked).map((r) => (r as { wordCount?: number }).wordCount ?? 0).filter(Boolean);
      return { yours: { ...rows[0], terms: undefined }, competitors: rows.slice(1).map((r) => ({ ...r, terms: undefined })), wordCountBenchmark: { yours: yours.wordCount ?? 0, competitorAvg: compWords.length ? Math.round(compWords.reduce((s, n) => s + n, 0) / compWords.length) : null, competitorMax: compWords.length ? Math.max(...compWords) : null }, contentGapTerms: gapTerms };
    }),
  );

  server.registerTool(
    "social_preview_check",
    {
      title: "Open Graph / Twitter card preview check",
      description: "Validate how a page previews when shared (social networks, messaging apps, AI chat link cards): og:title/description/image/url/type, twitter:card, image reachability, dimensions (recommended 1200x630), file size and content type, plus fallbacks used when tags are missing.",
      inputSchema: { url: z.string().url() },
    },
    tool(async (a) => {
      const res = await fetchWithTimeout(a.url);
      const $ = loadHtml(await res.text());
      const meta = (sel: string) => $(sel).first().attr("content")?.trim() ?? null;
      const og = { title: meta('meta[property="og:title"]'), description: meta('meta[property="og:description"]'), image: meta('meta[property="og:image"]'), imageAlt: meta('meta[property="og:image:alt"]'), url: meta('meta[property="og:url"]'), type: meta('meta[property="og:type"]'), siteName: meta('meta[property="og:site_name"]'), locale: meta('meta[property="og:locale"]') };
      const tw = { card: meta('meta[name="twitter:card"]'), title: meta('meta[name="twitter:title"]'), description: meta('meta[name="twitter:description"]'), image: meta('meta[name="twitter:image"]'), site: meta('meta[name="twitter:site"]') };
      const fallback = { title: $("title").first().text().trim() || null, description: meta('meta[name="description"]') };
      const issues: string[] = [];
      if (!og.title) issues.push(`og:title missing (falls back to <title>: ${fallback.title ?? "none"})`);
      if (!og.description) issues.push("og:description missing");
      if (!og.image) issues.push("og:image missing: shares will show no image");
      if (!og.url) issues.push("og:url missing");
      if (!og.type) issues.push("og:type missing (use 'website' or 'article')");
      if (!tw.card) issues.push("twitter:card missing (use 'summary_large_image')");
      let image: Record<string, unknown> | null = null;
      if (og.image) {
        try {
          const imgUrl = new URL(og.image, a.url).toString();
          const ir = await fetchWithTimeout(imgUrl, {}, 20_000);
          const buf = Buffer.from(await ir.arrayBuffer());
          let dims: { width?: number; height?: number; type?: string } = {};
          try { dims = imageSize(buf); } catch { /* not an image */ }
          image = { url: imgUrl, status: ir.status, contentType: ir.headers.get("content-type"), sizeKB: Math.round(buf.length / 1024), width: dims.width ?? null, height: dims.height ?? null, format: dims.type ?? null, absolute: /^https?:\/\//.test(og.image) };
          if (ir.status !== 200) issues.push(`og:image returns HTTP ${ir.status}`);
          if (!/^https?:\/\//.test(og.image)) issues.push("og:image should be an absolute https URL");
          if (dims.width && dims.height) {
            if (dims.width < 1200 || dims.height < 630) issues.push(`og:image is ${dims.width}x${dims.height}; recommended 1200x630 or larger`);
            const ratio = dims.width / dims.height;
            if (Math.abs(ratio - 1.91) > 0.25) issues.push(`og:image aspect ratio ${round(ratio, 2)}; recommended ~1.91:1`);
          } else if (ir.status === 200) issues.push("Could not read og:image dimensions (unsupported format?)");
          if (buf.length > 5 * 1024 * 1024) issues.push("og:image larger than 5 MB; some platforms will drop it");
        } catch (e) { issues.push(`og:image fetch failed: ${(e as Error).message}`); }
      }
      if (og.title && og.title.length > 70) issues.push(`og:title is ${og.title.length} chars; keep under ~70`);
      if (og.description && og.description.length > 200) issues.push(`og:description is ${og.description.length} chars; keep under ~200`);
      return { url: a.url, openGraph: og, twitter: tw, fallback, image, issues, ok: issues.length === 0 };
    }),
  );

  server.registerTool(
    "keyword_suggest",
    {
      title: "Keyword ideas from Google Autocomplete",
      description:
        "Expand seed keywords using Google Autocomplete suggestions (free, no key): the seed itself, question prefixes (how/what/why/best/cómo/qué...), and optionally a-z suffix expansion. Set language (hl) and country (gl) to match the market, e.g. hl='es', gl='es' or hl='en', gl='gb'. Pass several related seeds at once in seeds (one call instead of one per keyword); the reply then lists suggestions per seed, plus the words that recur across seeds (sharedWords, seed words excluded) and any identical suggestions. Useful for long-tail and FAQ ideas. Suggestions carry no volumes: size them with bing_keyword_volume.",
      inputSchema: {
        seed: z.string().min(2).optional().describe("One keyword to expand."),
        seeds: z.array(z.string().min(2)).max(10).optional().describe("Several keywords to expand in one call (up to 10, together with seed). Keep alphabet off for more than a couple: each seed costs 13+ requests, 39 with alphabet."),
        hl: z.string().default("en").describe("Interface language code."),
        gl: z.string().default("us").describe("Country code."),
        questions: z.boolean().default(true),
        alphabet: z.boolean().default(false).describe("Also expand with 'seed a', 'seed b', ... (26 extra requests)."),
        extraPrefixes: z.array(z.string()).optional().describe("Custom prefixes/suffix words to combine with the seed."),
      },
    },
    tool(async (a, extra) => {
      const seeds = [...new Set([...(a.seed ? [a.seed] : []), ...(a.seeds ?? [])].map((s) => s.trim()).filter((s) => s.length >= 2))];
      if (!seeds.length) throw new Error("Give a keyword in seed, or several in seeds.");
      if (seeds.length > 10) throw new Error(`At most 10 seeds per call (got ${seeds.length}); split them over several calls.`);
      const prefixesByLang: Record<string, string[]> = {
        en: ["how", "what", "why", "when", "where", "which", "is", "can", "best", "vs", "near", "cheap", "price"],
        es: ["cómo", "qué", "por qué", "cuándo", "dónde", "cuál", "es", "mejor", "precio", "barato", "cerca de", "vs"],
        ca: ["com", "què", "per què", "quan", "on", "quin", "millor", "preu"],
        de: ["wie", "was", "warum", "wann", "wo", "welche", "beste", "preis", "günstig"],
        fr: ["comment", "quoi", "pourquoi", "quand", "où", "quel", "meilleur", "prix", "pas cher"],
        it: ["come", "cosa", "perché", "quando", "dove", "quale", "migliore", "prezzo"],
        pt: ["como", "o que", "por que", "quando", "onde", "qual", "melhor", "preço", "barato"],
        ru: ["как", "что", "почему", "когда", "где", "какой", "лучший", "цена"],
        uk: ["як", "що", "чому", "коли", "де", "який", "найкращий", "ціна"],
        ar: ["كيف", "ما", "لماذا", "متى", "أين", "أفضل", "سعر"],
        he: ["איך", "מה", "למה", "מתי", "איפה", "הכי טוב", "מחיר"],
        zh: ["怎么", "如何", "为什么", "哪里", "哪个", "多少钱", "推荐", "价格"],
        "zh-tw": ["怎麼", "如何", "為什麼", "哪裡", "哪個", "多少錢", "推薦", "價格"],
        "zh-hk": ["點樣", "如何", "為什麼", "邊度", "幾錢", "推介", "價錢"],
        ja: ["どう", "なぜ", "いつ", "どこ", "どれ", "おすすめ", "料金", "やり方"],
        ko: ["어떻게", "왜", "언제", "어디", "추천", "가격", "방법"],
      };
      const prefixes = a.questions ? (prefixesByLang[a.hl.toLowerCase()] ?? prefixesByLang[a.hl.split("-")[0].toLowerCase()] ?? prefixesByLang.en) : [];
      const queriesFor = (seed: string) => {
        const q: { seed: string; label: string; q: string }[] = [{ seed, label: "seed", q: seed }, ...prefixes.map((p) => ({ seed, label: p, q: `${p} ${seed}` })), ...(a.extraPrefixes ?? []).map((p) => ({ seed, label: p, q: `${p} ${seed}` }))];
        if (a.alphabet) for (const c of "abcdefghijklmnopqrstuvwxyz") q.push({ seed, label: `+${c}`, q: `${seed} ${c}` });
        return q;
      };
      const queries = seeds.flatMap(queriesFor);
      // Autocomplete is free but not unlimited; a burst far beyond this starts coming back empty.
      if (queries.length > 200) throw new Error(`That is ${queries.length} Autocomplete requests (${seeds.length} seeds${a.alphabet ? " with alphabet" : ""}); the limit is 200 per call. Use fewer seeds or turn alphabet off.`);
      const fetchSuggest = async (q: string): Promise<string[]> => {
        const url = `https://suggestqueries.google.com/complete/search?client=firefox&hl=${encodeURIComponent(a.hl)}&gl=${encodeURIComponent(a.gl)}&q=${encodeURIComponent(q)}`;
        const res = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36" } }, 15_000);
        if (!res.ok) return [];
        const data = (await res.json()) as [string, string[]];
        return Array.isArray(data?.[1]) ? data[1] : [];
      };
      const stop = heartbeat(extra, `expanding ${seeds.length} seed${seeds.length > 1 ? "s" : ""}`);
      let groups: { seed: string; label: string; query: string; suggestions: string[] }[];
      try {
        groups = await mapLimit(queries, 4, async ({ seed, label, q }) => ({ seed, label, query: q, suggestions: await fetchSuggest(q) }));
      } finally {
        stop();
      }
      const summarize = (gs: typeof groups) => {
        const all = new Set<string>();
        for (const g of gs) for (const s of g.suggestions) all.add(s.toLowerCase());
        return { all: [...all], questions: [...all].filter((s) => isQuestion(s)) };
      };
      if (seeds.length === 1) {
        const { all, questions } = summarize(groups);
        return { seed: seeds[0], hl: a.hl, gl: a.gl, requests: groups.length, uniqueSuggestions: all.length, questions, groups: groups.filter((g) => g.suggestions.length).map(({ seed: _s, ...g }) => g), all };
      }
      const bySeed = seeds.map((seed) => ({ seed, ...summarize(groups.filter((g) => g.seed === seed)) }));
      return { seeds, hl: a.hl, gl: a.gl, requests: groups.length, ...multiSeedSummary(bySeed, [...prefixes, ...(a.extraPrefixes ?? [])]) };
    }),
  );
}

/**
 * Combine per-seed Autocomplete results: totals, the union of questions, identical suggestions that two
 * or more seeds return, and the words that recur across seeds. Autocomplete answers start with the seed,
 * so different seeds rarely give the same full suggestion; the words they add ("free", "checklist",
 * "near me") are what overlaps, and a word several seeds pull in is demand one page can serve. Seed words
 * and the prefixes the tool itself put in front of every seed (`ignore`: how, what, best...) are left
 * out, or they would top the list for every call; a trailing "s" is ignored when comparing, so "tool"
 * does not count as new for the seed "seo tools". Pure, for tests.
 */
export function multiSeedSummary(bySeed: { seed: string; all: string[]; questions: string[] }[], ignore: string[] = []) {
  const seen = new Map<string, number>();
  for (const s of bySeed) for (const x of s.all) seen.set(x, (seen.get(x) ?? 0) + 1);
  const base = (w: string) => (w.length > 3 ? w.replace(/s$/, "") : w);
  const known = new Set([...bySeed.map((s) => s.seed), ...ignore].flatMap((x) => contentWords(x)).map(base));
  const words = new Map<string, { seeds: Set<number>; suggestions: number }>();
  bySeed.forEach((s, i) => {
    for (const x of s.all) for (const w of new Set(contentWords(x))) {
      if (known.has(base(w))) continue;
      const e = words.get(w) ?? { seeds: new Set<number>(), suggestions: 0 };
      e.seeds.add(i);
      e.suggestions++;
      words.set(w, e);
    }
  });
  return {
    uniqueSuggestions: seen.size,
    questions: [...new Set(bySeed.flatMap((s) => s.questions))],
    shared: [...seen].filter(([, n]) => n > 1).sort((x, y) => y[1] - x[1]).map(([x, n]) => ({ suggestion: x, seeds: n })),
    sharedWords: [...words]
      .filter(([, e]) => e.seeds.size > 1)
      .sort((x, y) => y[1].seeds.size - x[1].seeds.size || y[1].suggestions - x[1].suggestions)
      .slice(0, 30)
      .map(([word, e]) => ({ word, seeds: e.seeds.size, suggestions: e.suggestions })),
    bySeed: bySeed.map((s) => ({ seed: s.seed, uniqueSuggestions: s.all.length, questions: s.questions, all: s.all })),
  };
}
